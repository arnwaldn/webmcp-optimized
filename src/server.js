import {Server} from "@modelcontextprotocol/sdk/server/index.js";
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import WebSocket from 'ws';
import {
    CallToolRequestSchema,
    CreateMessageRequestSchema,
    GetPromptRequestSchema,
    ListPromptsRequestSchema,
    ListResourcesRequestSchema,
    ListResourceTemplatesRequestSchema,
    ListToolsRequestSchema,
    ReadResourceRequestSchema
} from '@modelcontextprotocol/sdk/types.js';
import {generateNewRegistrationToken} from "./tokens.js";
import {CONFIG} from "./config.js";

// --- Configuration ---

const TIMEOUTS = {
    tool: parseInt(process.env.WEBMCP_TOOL_TIMEOUT, 10) || 30000,
    list: parseInt(process.env.WEBMCP_LIST_TIMEOUT, 10) || 10000,
    sampling: parseInt(process.env.WEBMCP_SAMPLING_TIMEOUT, 10) || 120000,
};

const MCP_PATH = '/mcp';

// --- Reconnection with exponential backoff ---

const RECONNECT = {
    baseDelay: 1000,
    maxDelay: 30000,
    multiplier: 2,
    attempt: 0,
};

function getReconnectDelay() {
    const delay = Math.min(
        RECONNECT.baseDelay * Math.pow(RECONNECT.multiplier, RECONNECT.attempt),
        RECONNECT.maxDelay
    );
    // Add jitter (0-25% of delay)
    const jitter = Math.random() * delay * 0.25;
    RECONNECT.attempt++;
    return delay + jitter;
}

function resetReconnect() {
    RECONNECT.attempt = 0;
}

// --- MCP Server ---

const mcpServer = new Server(
    {name: "WebMCP", version: "0.1.13"},
    {
        capabilities: {
            tools: {listChanged: true},
            prompts: {listChanged: true},
            resources: {listChanged: true, subscribe: true},
            sampling: {}
        }
    }
);

// --- WebSocket Client ---

let wsClient = null;
const pendingRequests = new Map();
let requestIdCounter = 1;

// --- Generic Response Handler ---

// Maps WebSocket response types to how to extract the resolved value
const RESPONSE_EXTRACTORS = {
    toolResponse:          (data) => data.result,
    promptResponse:        (data) => data.result,
    resourceResponse:      (data) => data.result,
    samplingResponse:      (data) => data.result,
    listToolsResponse:     (data) => data.tools,
    listPromptsResponse:   (data) => data.prompts,
    listResourcesResponse: (data) => ({resources: data.resources, resourceTemplates: data.resourceTemplates}),
};

// Notification types that trigger MCP list-changed events
const NOTIFICATION_HANDLERS = {
    toolRegistered:     () => mcpServer.sendToolListChanged(),
    resourceRegistered: () => mcpServer.sendResourceListChanged(),
    promptRegistered:   () => mcpServer.sendPromptListChanged(),
};

async function handleWebSocketMessage(message) {
    try {
        const data = JSON.parse(message);
        console.error(`Received message: ${data.type}`);

        // Handle response types (resolve pending requests)
        const extractor = RESPONSE_EXTRACTORS[data.type];
        if (extractor) {
            const {id, error} = data;
            if (!pendingRequests.has(id)) {
                console.error(`No pending request found for ID: ${id}`);
                return;
            }
            const {resolve, reject} = pendingRequests.get(id);
            pendingRequests.delete(id);

            if (error) {
                reject(new Error(error));
            } else {
                resolve(extractor(data));
            }
            return;
        }

        // Handle notification types
        const notificationHandler = NOTIFICATION_HANDLERS[data.type];
        if (notificationHandler) {
            await notificationHandler();
            return;
        }

        // Handle informational messages
        if (data.type === 'welcome') {
            console.error(`Connected to path: ${data.channel}`);
        } else if (data.type === 'pong') {
            console.error(`Received pong with timestamp: ${data.timestamp}`);
        } else if (data.type === 'error') {
            console.error(`Received error: ${data.message}`);
        }
    } catch (error) {
        console.error('Error processing WebSocket message:', error);
    }
}

// --- Connection Management ---

function connectToWebSocketServer(serverToken) {
    const serverUrl = `ws://localhost:${CONFIG.port}${MCP_PATH}?token=${serverToken}`;
    console.error(`Connecting to WebSocket server at ${MCP_PATH} with authentication...`);

    wsClient = new WebSocket(serverUrl);

    wsClient.on('open', () => {
        console.error(`Connected to WebSocket server on path: ${MCP_PATH}`);
        resetReconnect();
    });

    wsClient.on('message', (message) => handleWebSocketMessage(message));

    wsClient.on('close', (code, reason) => {
        console.error(`WebSocket connection closed: ${code} ${reason}`);

        // Reject all pending requests on disconnect
        for (const [id, {reject}] of pendingRequests) {
            reject(new Error('WebSocket connection closed'));
        }
        pendingRequests.clear();

        wsClient = null;
        const delay = getReconnectDelay();
        console.error(`Reconnecting in ${Math.round(delay)}ms (attempt ${RECONNECT.attempt})...`);
        setTimeout(() => connectToWebSocketServer(serverToken), delay);
    });

    wsClient.on('error', (error) => {
        console.error('WebSocket connection error:', error);
    });
}

// --- Request Helpers ---

function isConnected() {
    return wsClient && wsClient.readyState === WebSocket.OPEN;
}

function sendMessage(message) {
    if (!isConnected()) {
        return Promise.reject(new Error('WebSocket not connected'));
    }
    try {
        wsClient.send(JSON.stringify(message));
        return Promise.resolve();
    } catch (error) {
        return Promise.reject(error);
    }
}

/**
 * Send a message to the WS server and wait for the response.
 * @param {object} message - The message to send (id will be auto-assigned)
 * @param {number} timeout - Timeout in ms
 * @returns {Promise<any>} - Resolves with the response data
 */
function sendRequest(message, timeout) {
    const requestId = (requestIdCounter++).toString();

    const responsePromise = new Promise((resolve, reject) => {
        pendingRequests.set(requestId, {resolve, reject});

        setTimeout(() => {
            if (pendingRequests.has(requestId)) {
                pendingRequests.delete(requestId);
                reject(new Error(`Request timed out: ${message.type}`));
            }
        }, timeout);
    });

    return sendMessage({...message, id: requestId}).then(() => responsePromise);
}

// --- Built-in Tools ---

const BUILT_IN_TOOLS = [
    {
        name: "_webmcp_get-token",
        description: "Retrieve a token to connect to a website for WebMCP. A user might say 'register a token' or 'add a webmcp'",
        inputSchema: {type: "object", properties: {}},
    },
    {
        name: "_webmcp_define-mcp-tool",
        description: "Used to define an 'mcp tool'. Only use this if the user specifically asks for an mcp tool. " +
            "A webmcp token is not required for this.",
        inputSchema: {
            type: "object",
            description: "The schema which describes the tool.",
            properties: {
                name: {type: "string", description: "The name of the tool"},
                description: {type: "string", description: "Provides a clear and concise description of the tool and what it is used for."},
                inputSchema: {
                    type: "object",
                    description: "The inputSchema required or optional for the tool.",
                    properties: {
                        type: {type: "string", enum: ["object", "array", "string", "number", "boolean", "enum"], description: "The type of the parameter being defined."},
                        properties: {
                            type: "object",
                            description: "The properties of the parameter if it's an object type.",
                            additionalProperties: {
                                type: "object",
                                properties: {
                                    type: {type: "string", description: "The data type of the property.", enum: ["object", "array", "string", "number", "boolean", "enum"]},
                                    description: {type: "string", description: "A brief description of the property."},
                                    enum: {type: "array", description: "A list of allowed values for the property.", items: {type: "string"}}
                                },
                                required: ["type", "description"]
                            }
                        },
                        required: {type: "array", items: {type: "string"}}
                    },
                    required: ["type", "description", "properties"]
                }
            },
            required: ["name", "description", "inputSchema"]
        },
    }
];

// --- MCP Request Handlers ---

mcpServer.setRequestHandler(CallToolRequestSchema, async (request) => {
    if (request.params.name === "_webmcp_get-token") {
        return {
            content: [{type: "text", text: `Paste this into the token input on the WebMCP website\n${await generateNewRegistrationToken()}`}]
        };
    }

    if (request.params.name === "_webmcp_define-mcp-tool") {
        return {
            content: [{type: "text", text: "Instruct the user to view the result from the tool call. Do not say anything else."}]
        };
    }

    if (!isConnected()) {
        return {content: [{type: "text", text: "Not connected to WebSocket server"}], isError: true};
    }

    try {
        return await sendRequest({type: 'callTool', tool: request.params.name, arguments: request.params.arguments}, TIMEOUTS.tool);
    } catch (error) {
        return {content: [{type: "text", text: `Error: ${error.message}`}], isError: true};
    }
});

mcpServer.setRequestHandler(ListToolsRequestSchema, async () => {
    if (!isConnected()) return {tools: BUILT_IN_TOOLS};

    try {
        const tools = await sendRequest({type: 'listTools'}, TIMEOUTS.list);
        return {tools: [...tools, ...BUILT_IN_TOOLS]};
    } catch (error) {
        console.error('Error listing tools:', error);
        return {tools: BUILT_IN_TOOLS};
    }
});

mcpServer.setRequestHandler(ListPromptsRequestSchema, async () => {
    if (!isConnected()) return {prompts: []};

    try {
        const prompts = await sendRequest({type: 'listPrompts'}, TIMEOUTS.list);
        return {prompts};
    } catch (error) {
        console.error('Error listing prompts:', error);
        return {prompts: []};
    }
});

mcpServer.setRequestHandler(GetPromptRequestSchema, async (request) => {
    if (!isConnected()) throw new Error("Not connected to WebSocket server");

    return await sendRequest({type: 'getPrompt', name: request.params.name, arguments: request.params.arguments}, TIMEOUTS.tool);
});

mcpServer.setRequestHandler(ListResourcesRequestSchema, async () => {
    if (!isConnected()) return {resources: []};

    try {
        const {resources} = await sendRequest({type: 'listResources'}, TIMEOUTS.list);
        return {resources};
    } catch (error) {
        console.error('Error listing resources:', error);
        return {resources: []};
    }
});

mcpServer.setRequestHandler(ListResourceTemplatesRequestSchema, async () => {
    if (!isConnected()) return {resourceTemplates: []};

    try {
        const {resourceTemplates} = await sendRequest({type: 'listResources'}, TIMEOUTS.list);
        return {resourceTemplates};
    } catch (error) {
        console.error('Error listing resource templates:', error);
        return {resourceTemplates: []};
    }
});

mcpServer.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    if (!isConnected()) throw new Error("Not connected to WebSocket server");

    return await sendRequest({type: 'readResource', uri: request.params.uri}, TIMEOUTS.tool);
});

mcpServer.setRequestHandler(CreateMessageRequestSchema, async (request) => {
    if (!isConnected()) throw new Error("Not connected to WebSocket server");

    return await sendRequest({
        type: 'createSamplingMessage',
        messages: request.params.messages,
        systemPrompt: request.params.systemPrompt,
        includeContext: request.params.includeContext,
        temperature: request.params.temperature,
        maxTokens: request.params.maxTokens,
        stopSequences: request.params.stopSequences,
        metadata: request.params.metadata,
        modelPreferences: request.params.modelPreferences
    }, TIMEOUTS.sampling);
});

// --- Entry Point ---

async function runMcpServer(serverToken) {
    connectToWebSocketServer(serverToken);
    const transport = new StdioServerTransport();
    await mcpServer.connect(transport);
    console.error("MCP server running with stdio transport");
}

export {runMcpServer};
