import {WebSocketServer, WebSocket} from 'ws';
// Note: url.parse is deprecated but used by the WS library internals.
// We use URL constructor instead for our own parsing.
import {
    deleteToken,
    generateToken,
    getToken,
    loadAuthorizedTokens,
    saveAuthorizedTokens,
    setToken,
} from './tokens.js';
import {CONFIG, HOST, formatChannel} from './config.js';

// --- Constants ---

const MCP_PATH = '/mcp';
const REGISTER_PATH = '/register';

// --- Timeouts (configurable via env vars) ---

const TIMEOUTS = {
    tool: parseInt(process.env.WEBMCP_BRIDGE_TOOL_TIMEOUT, 10) || 30000,
    prompt: parseInt(process.env.WEBMCP_BRIDGE_PROMPT_TIMEOUT, 10) || 30000,
    resource: parseInt(process.env.WEBMCP_BRIDGE_RESOURCE_TIMEOUT, 10) || 30000,
    sampling: parseInt(process.env.WEBMCP_BRIDGE_SAMPLING_TIMEOUT, 10) || 120000,
    registration: parseInt(process.env.WEBMCP_BRIDGE_REGISTRATION_TIMEOUT, 10) || 30000,
};

// --- State ---

const channels = {};
const toolsRegistry = {};
const promptsRegistry = {};
const resourcesRegistry = {};
const pendingRequests = {};
let requestIdCounter = 1;

// --- WebSocket Server Factory ---

/**
 * Create and wire a WebSocketServer on top of the given HTTP server.
 * @param {import('http').Server} httpServer
 * @returns {WebSocketServer}
 */
export function createWsBridge(httpServer) {
    const wss = new WebSocketServer({
        server: httpServer,
        clientTracking: true,
        verifyClient: verifyClientToken,
    });

    wss.on('connection', handleConnection);

    return wss;
}

// --- Auth ---

async function verifyClientToken(info, callback) {
    const url = new URL(`https://${HOST}${info.req.url}`);
    const clientToken = url.searchParams.get('token');
    const path = url.pathname || '/';

    if (path === MCP_PATH) {
        if (clientToken === process.env.WEBMCP_SERVER_TOKEN) {
            return callback(true);
        }
        console.error('Invalid MCP token provided');
        return callback(false, 401, 'Unauthorized - Invalid MCP token');
    }

    if (path === REGISTER_PATH) {
        return callback(true);
    }

    if (!clientToken) {
        console.error('No token provided for path:', path);
        return callback(false, 401, 'Unauthorized - No token provided');
    }

    await loadAuthorizedTokens();

    if (getToken(path) === clientToken) {
        return callback(true);
    }

    console.error(`Unauthorized connection attempt to ${path}`);
    return callback(false, 401, 'Unauthorized - Invalid channel-token pair');
}

// --- Channel Helpers ---

function getOrCreateChannel(channelPath) {
    if (!channels[channelPath]) {
        channels[channelPath] = new Set();
        console.error(`Created new channel for path: ${channelPath}`);
    } else if (channels[channelPath].closeTimeout) {
        clearTimeout(channels[channelPath].closeTimeout);
        delete channels[channelPath].closeTimeout;
        console.error(`Cancelled channel closure for ${channelPath} as a new client connected`);
    }
    return channels[channelPath];
}

function getFirstClient(channelPath) {
    const ch = channels[channelPath];
    if (!ch || ch.size === 0) return null;
    return ch.values().next().value;
}

// --- Notification ---

function sendNotification(clientWs, channelPath, notificationType, data, mcpOnly = false) {
    if (clientWs && clientWs.readyState === WebSocket.OPEN && !mcpOnly) {
        clientWs.send(JSON.stringify({type: notificationType, ...data}));
    }

    if (channels[MCP_PATH] && channels[MCP_PATH].size > 0) {
        channels[MCP_PATH].values().forEach((mcpClient) => {
            if (mcpClient && mcpClient.readyState === WebSocket.OPEN) {
                const mcpData = {...data};
                if (mcpData.name && channelPath) {
                    mcpData.name = `${channelPath.slice(1)}-${mcpData.name}`;
                }
                mcpClient.send(JSON.stringify({type: notificationType, ...mcpData}));
            }
        });
    }
}

// --- Generic Request Forwarding ---

/**
 * Forward a request to a target channel client with pending-request tracking.
 * Deduplicates the pattern used by callTool, getPrompt, readResource, createSamplingMessage.
 *
 * @param {WebSocket} requesterWs — who asked
 * @param {string} targetChannel — channel to forward to
 * @param {string} responseType — e.g. 'toolResponse'
 * @param {object} payload — message to send (without id)
 * @param {number} timeout — ms before timeout
 * @param {string} timeoutLabel — human label for timeout error
 * @returns {boolean} true if forwarded, false if error sent back
 */
function forwardRequest(requesterWs, targetChannel, responseType, payload, timeout, timeoutLabel) {
    const targetClient = getFirstClient(targetChannel);
    if (!targetClient) {
        safeSend(requesterWs, {
            id: payload._originalId,
            type: responseType,
            error: `No clients available in channel ${targetChannel} to handle: ${timeoutLabel}`,
        });
        return false;
    }

    const requestId = (requestIdCounter++).toString();
    const originalId = payload._originalId;
    delete payload._originalId;

    pendingRequests[requestId] = {
        originalId,
        requesterWs,
        timestamp: Date.now(),
    };

    setTimeout(() => {
        if (pendingRequests[requestId]) {
            const {requesterWs: ws, originalId: oid} = pendingRequests[requestId];
            delete pendingRequests[requestId];
            safeSend(ws, {id: oid, type: responseType, error: `Request timed out: ${timeoutLabel}`});
        }
    }, timeout);

    targetClient.send(JSON.stringify({id: requestId, ...payload}));
    return true;
}

function safeSend(ws, data) {
    try {
        if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify(data));
        }
    } catch (err) {
        console.error('Error sending message:', err);
    }
}

// --- Generic Response Forwarder ---

function forwardResponse(responseType, data) {
    const {id, result, error} = data;

    if (!pendingRequests[id]) {
        console.error(`No pending request found for ID: ${id}`);
        return;
    }

    const {requesterWs, originalId} = pendingRequests[id];
    delete pendingRequests[id];

    safeSend(requesterWs, {id: originalId, type: responseType, result, error});
}

// --- Connection Handler ---

function handleConnection(ws, req) {
    const parsedUrl = new URL(req.url, `http://${HOST}`);
    const clientChannel = parsedUrl.pathname || '/';

    console.error(`Client connected from ${req.socket.remoteAddress} to path: ${clientChannel}`);

    if (clientChannel === REGISTER_PATH) {
        handleRegistration(ws);
        return;
    }

    const channel = getOrCreateChannel(clientChannel);
    channel.add(ws);

    ws.send(JSON.stringify({
        type: 'welcome',
        channel: clientChannel,
        message: `Connected to path: ${clientChannel}`,
    }));

    ws.on('message', (message) => handleMessage(ws, clientChannel, message));
    ws.on('close', () => handleDisconnect(ws, clientChannel));
    ws.on('error', (error) => {
        console.error('WebSocket error:', error);
        const ch = channels[clientChannel];
        if (ch) ch.delete(ws);
    });
}

// --- Registration Endpoint ---

function handleRegistration(ws) {
    let timeout = setTimeout(() => {
        console.error('Registration timeout - closing connection');
        ws.close(1008, 'Registration timeout');
    }, TIMEOUTS.registration);

    ws.once('message', async (message) => {
        clearTimeout(timeout);

        try {
            const encodedData = message.toString();
            const decodedJson = Buffer.from(encodedData, 'base64').toString('utf8');
            const connectionData = JSON.parse(decodedJson);
            const {host, token} = connectionData;

            if (!token || token.length < 16) {
                ws.send(JSON.stringify({type: 'error', message: 'Invalid token provided'}));
                ws.close(1008, 'Invalid token');
                return;
            }

            const serverChannel = formatChannel(`${HOST}:${CONFIG.port}`);
            await loadAuthorizedTokens();

            if (token !== getToken(serverChannel)) {
                ws.send(JSON.stringify({type: 'error', message: 'Invalid token provided'}));
                ws.close(1008, 'Invalid token');
                return;
            }

            // Consume registration token, issue session token
            deleteToken(serverChannel);
            const sessionToken = generateToken();
            const channelPath = formatChannel(host);

            setToken(channelPath, sessionToken);
            await saveAuthorizedTokens();

            ws.send(JSON.stringify({
                type: 'registerSuccess',
                channel: channelPath,
                message: `Registration successful for ${channelPath}`,
                token: sessionToken,
            }));

            console.error(`Registered channel: ${channelPath}`);
            ws.close(1000, 'Registration complete');
        } catch (error) {
            console.error('Registration error:', error);
            ws.send(JSON.stringify({type: 'error', message: 'Registration error'}));
            ws.close(1011, 'Registration error');
        }
    });
}

// --- Message Router ---

const MESSAGE_HANDLERS = {
    ping:                  handlePing,
    registerTool:          handleRegisterTool,
    registerPrompt:        handleRegisterPrompt,
    registerResource:      handleRegisterResource,
    listTools:             handleListTools,
    listPrompts:           handleListPrompts,
    listResources:         handleListResources,
    callTool:              handleCallTool,
    getPrompt:             handleGetPrompt,
    readResource:          handleReadResource,
    createSamplingMessage: handleCreateSamplingMessage,
};

const RESPONSE_TYPES = new Set([
    'toolResponse', 'promptResponse', 'resourceResponse', 'samplingResponse',
]);

function handleMessage(ws, clientChannel, message) {
    try {
        const data = JSON.parse(message);
        console.error(`Received message: ${data.type} on ${clientChannel}`);

        if (RESPONSE_TYPES.has(data.type)) {
            forwardResponse(data.type, data);
            return;
        }

        const handler = MESSAGE_HANDLERS[data.type];
        if (handler) {
            handler(ws, clientChannel, data);
        } else {
            safeSend(ws, {type: 'error', message: `Unknown message type: ${data.type}`});
        }
    } catch (error) {
        console.error('Error processing WebSocket message:', error);
        safeSend(ws, {type: 'error', message: 'Invalid message format'});
    }
}

// --- Ping ---

function handlePing(ws, _channel, data) {
    ws.send(JSON.stringify({id: data.id, type: 'pong', timestamp: Date.now()}));
}

// --- Registration Handlers ---

function handleRegisterTool(ws, channelPath, data) {
    const {name, description, inputSchema} = data;
    if (!name) {
        safeSend(ws, {type: 'error', message: 'Tool name is required'});
        return;
    }

    const toolId = `${channelPath.slice(1)}-${name}`;
    toolsRegistry[toolId] = {
        channel: channelPath, name, originalName: name,
        description: description || `Tool: ${name}`,
        inputSchema,
    };

    sendNotification(ws, channelPath, 'toolRegistered', {name, toolId});
    console.error(`Tool registered: ${toolId}`);
}

function handleRegisterPrompt(ws, channelPath, data) {
    const {name, description, arguments: promptArgs} = data;
    if (!name) {
        safeSend(ws, {type: 'error', message: 'Prompt name is required'});
        return;
    }

    const promptId = `${channelPath.slice(1)}-${name}`;
    promptsRegistry[promptId] = {
        channel: channelPath, name, originalName: name,
        description: description || `Prompt: ${name}`,
        arguments: promptArgs || [],
    };

    sendNotification(ws, channelPath, 'promptRegistered', {name, promptId});
    console.error(`Prompt registered: ${promptId}`);
}

function handleRegisterResource(ws, channelPath, data) {
    const {uri, name, description, mimeType, isTemplate, uriTemplate} = data;
    if ((!uri && !uriTemplate) || !name) {
        safeSend(ws, {type: 'error', message: 'Resource URI/template and name are required'});
        return;
    }

    const resourceId = `${channelPath.slice(1)}-${name}`;
    resourcesRegistry[resourceId] = {
        channel: channelPath, name, originalName: name,
        description: description || `Resource: ${name}`,
        uri, uriTemplate, isTemplate: !!isTemplate, mimeType,
    };

    sendNotification(ws, channelPath, 'resourceRegistered', {name, resourceId});
    console.error(`Resource registered: ${resourceId}`);
}

// --- List Handlers ---

function handleListTools(ws, clientChannel, data) {
    const isMcp = clientChannel === MCP_PATH;
    const tools = isMcp
        ? Object.values(toolsRegistry).map(t => ({
            name: `${t.channel.slice(1)}-${t.originalName}`,
            description: t.description,
            inputSchema: t.inputSchema,
        }))
        : Object.values(toolsRegistry)
            .filter(t => t.channel === clientChannel)
            .map(t => ({name: t.originalName, description: t.description, inputSchema: t.inputSchema}));

    console.error(`Sending ${tools.length} tools to ${isMcp ? 'MCP' : clientChannel}`);
    ws.send(JSON.stringify({id: data.id, type: 'listToolsResponse', tools}));
}

function handleListPrompts(ws, clientChannel, data) {
    const isMcp = clientChannel === MCP_PATH;
    const prompts = isMcp
        ? Object.values(promptsRegistry).map(p => ({
            name: `${p.channel.slice(1)}-${p.originalName}`,
            description: p.description,
            arguments: p.arguments,
        }))
        : Object.values(promptsRegistry)
            .filter(p => p.channel === clientChannel)
            .map(p => ({name: p.originalName, description: p.description, arguments: p.arguments}));

    console.error(`Sending ${prompts.length} prompts to ${isMcp ? 'MCP' : clientChannel}`);
    ws.send(JSON.stringify({id: data.id, type: 'listPromptsResponse', prompts}));
}

function handleListResources(ws, clientChannel, data) {
    const isMcp = clientChannel === MCP_PATH;
    const resources = [];
    const resourceTemplates = [];

    const entries = isMcp
        ? Object.values(resourcesRegistry)
        : Object.values(resourcesRegistry).filter(r => r.channel === clientChannel);

    for (const r of entries) {
        const name = isMcp ? `${r.channel.slice(1)}-${r.originalName}` : r.originalName;
        if (r.isTemplate) {
            resourceTemplates.push({name, description: r.description, uriTemplate: r.uriTemplate, mimeType: r.mimeType});
        } else {
            resources.push({name, description: r.description, uri: r.uri, mimeType: r.mimeType});
        }
    }

    console.error(`Sending ${resources.length} resources + ${resourceTemplates.length} templates to ${isMcp ? 'MCP' : clientChannel}`);
    ws.send(JSON.stringify({id: data.id, type: 'listResourcesResponse', resources, resourceTemplates}));
}

// --- Call/Get/Read Handlers (using forwardRequest helper) ---

function handleCallTool(ws, callerChannel, data) {
    const {id, tool, arguments: args} = data;
    const isMcp = callerChannel === MCP_PATH;

    let targetChannel, toolName;

    if (isMcp && tool.startsWith('/')) {
        [targetChannel, toolName] = tool.slice(1).split('-').slice(1);
        targetChannel = `/${targetChannel}`;
    } else {
        if (!toolsRegistry[tool]) {
            safeSend(ws, {id, type: 'toolResponse', error: `Tool not found: ${tool}`});
            return;
        }
        const info = toolsRegistry[tool];
        targetChannel = info.channel;
        toolName = info.originalName;
    }

    forwardRequest(ws, targetChannel, 'toolResponse', {
        _originalId: id,
        type: 'callTool',
        tool: toolName,
        arguments: args,
    }, TIMEOUTS.tool, `tool:${toolName}`);

    console.error(`Tool call forwarded: ${toolName} to ${targetChannel}`);
}

function handleGetPrompt(ws, callerChannel, data) {
    const {id, name, arguments: args} = data;
    const isMcp = callerChannel === MCP_PATH;

    let targetChannel, promptName;

    if (isMcp && name.startsWith('/')) {
        [targetChannel, promptName] = name.slice(1).split('-').slice(1);
        targetChannel = `/${targetChannel}`;
    } else {
        const info = Object.values(promptsRegistry).find(
            p => p.channel === callerChannel && p.originalName === name
        );
        if (!info) {
            safeSend(ws, {id, type: 'promptResponse', error: `Prompt not found: ${name}`});
            return;
        }
        targetChannel = info.channel;
        promptName = info.originalName;
    }

    forwardRequest(ws, targetChannel, 'promptResponse', {
        _originalId: id,
        type: 'getPrompt',
        name: promptName,
        arguments: args,
    }, TIMEOUTS.prompt, `prompt:${promptName}`);

    console.error(`Prompt request forwarded: ${promptName} to ${targetChannel}`);
}

function handleReadResource(ws, _callerChannel, data) {
    const {id, uri} = data;

    // Find resource by exact URI match, then by template prefix
    let info = Object.values(resourcesRegistry).find(r => !r.isTemplate && r.uri === uri);
    if (!info) {
        info = Object.values(resourcesRegistry).find(
            r => r.isTemplate && uri.startsWith(r.uriTemplate.split('{')[0])
        );
    }

    if (!info) {
        safeSend(ws, {id, type: 'resourceResponse', error: `Resource not found for URI: ${uri}`});
        return;
    }

    forwardRequest(ws, info.channel, 'resourceResponse', {
        _originalId: id,
        type: 'readResource',
        uri,
    }, TIMEOUTS.resource, `resource:${uri}`);

    console.error(`Resource request forwarded: ${uri} to ${info.channel}`);
}

function handleCreateSamplingMessage(ws, callerChannel, data) {
    const {id, messages, systemPrompt, includeContext, temperature, maxTokens, stopSequences, metadata, modelPreferences} = data;

    if (callerChannel !== MCP_PATH) {
        safeSend(ws, {id, type: 'samplingResponse', error: 'Sampling is only available through MCP path'});
        return;
    }

    // Find any non-MCP channel with clients
    let targetChannel = null;
    for (const [ch, clients] of Object.entries(channels)) {
        if (ch !== MCP_PATH && clients.size > 0) {
            targetChannel = ch;
            break;
        }
    }

    if (!targetChannel) {
        safeSend(ws, {id, type: 'samplingResponse', error: 'No clients available to handle sampling request'});
        return;
    }

    forwardRequest(ws, targetChannel, 'samplingResponse', {
        _originalId: id,
        type: 'createSamplingMessage',
        messages, systemPrompt, includeContext, temperature, maxTokens, stopSequences, metadata, modelPreferences,
    }, TIMEOUTS.sampling, 'sampling');

    console.error(`Sampling request forwarded to ${targetChannel}`);
}

// --- Disconnect & Cleanup ---

function handleDisconnect(ws, clientChannel) {
    console.error(`Client disconnected from path: ${clientChannel}`);

    const channel = channels[clientChannel];
    if (!channel) return;

    channel.delete(ws);

    // Reject pending requests that were waiting on this client
    rejectPendingForWs(ws, 'Client disconnected');

    if (channel.size > 0) return;

    console.error(`Channel ${clientChannel} is empty, will close in 1 minute if no one joins`);

    channel.closeTimeout = setTimeout(async () => {
        if (channels[clientChannel] && channels[clientChannel].size === 0) {
            delete channels[clientChannel];
            console.error(`Removed empty channel: ${clientChannel}`);

            // Cleanup registries
            cleanupRegistryForChannel(toolsRegistry, clientChannel, 'tool');
            cleanupRegistryForChannel(promptsRegistry, clientChannel, 'prompt');
            cleanupRegistryForChannel(resourcesRegistry, clientChannel, 'resource');

            // Remove token
            if (clientChannel !== MCP_PATH) {
                deleteToken(clientChannel);
                await saveAuthorizedTokens();
                console.error(`Removed token for channel: ${clientChannel}`);
            }

            // Notify MCP of changes
            sendNotification(ws, undefined, 'toolRegistered', {}, true);
            sendNotification(ws, undefined, 'promptRegistered', {}, true);
            sendNotification(ws, undefined, 'resourceRegistered', {}, true);
        }
    }, 60000);
}

function cleanupRegistryForChannel(registry, channelPath, label) {
    for (const [id, info] of Object.entries(registry)) {
        if (info.channel === channelPath) {
            delete registry[id];
            console.error(`Removed ${label}: ${id} from ${channelPath}`);
        }
    }
}

// --- Pending Request Cleanup ---

/**
 * Reject all pending requests that were sent by a specific WebSocket.
 */
function rejectPendingForWs(ws, reason) {
    for (const [id, req] of Object.entries(pendingRequests)) {
        if (req.requesterWs === ws) {
            delete pendingRequests[id];
            // Can't send error back — the requester is the one who disconnected
            console.error(`Cleaned up pending request ${id}: ${reason}`);
        }
    }
}

/**
 * Reject all pending requests (used during shutdown).
 */
function drainPendingRequests() {
    const count = Object.keys(pendingRequests).length;
    for (const [id, {requesterWs, originalId}] of Object.entries(pendingRequests)) {
        safeSend(requesterWs, {
            id: originalId,
            type: 'error',
            error: 'Server shutting down',
        });
        delete pendingRequests[id];
    }
    if (count > 0) {
        console.error(`Drained ${count} pending requests`);
    }
}

// --- Graceful Shutdown ---

/**
 * Close all WebSocket connections across all channels.
 */
export function closeAllConnections() {
    drainPendingRequests();
    for (const channel of Object.values(channels)) {
        for (const ws of channel) {
            try { ws.close(); } catch {}
        }
    }
}

/**
 * Clear all pending channel cleanup timers (used in tests).
 */
export function clearChannelTimers() {
    for (const [path, channel] of Object.entries(channels)) {
        if (channel.closeTimeout) {
            clearTimeout(channel.closeTimeout);
            delete channel.closeTimeout;
        }
    }
}

// --- Exports ---

export {MCP_PATH};
