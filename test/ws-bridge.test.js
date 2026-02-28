import {describe, it, before, after, beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import {createHttpServer} from '../src/http-server.js';
import {createWsBridge, closeAllConnections, clearChannelTimers} from '../src/ws-bridge.js';
import {setConfig, HOST} from '../src/config.js';
import {setToken, generateToken, saveAuthorizedTokens} from '../src/tokens.js';
import {ensureConfigDir} from '../src/config.js';

// Track all opened WS for cleanup
const openSockets = [];

function waitForMessage(ws, type, timeout = 5000) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timeout waiting for ${type}`)), timeout);
        const handler = (raw) => {
            const msg = JSON.parse(raw.toString());
            if (msg.type === type) {
                clearTimeout(timer);
                ws.removeListener('message', handler);
                resolve(msg);
            }
        };
        ws.on('message', handler);
    });
}

/**
 * Connect to WS and wait for the welcome message in one step.
 * This avoids the race condition where the welcome arrives before the listener.
 */
function connectAndWelcome(port, path, token) {
    return new Promise((resolve, reject) => {
        const url = `ws://${HOST}:${port}${path}?token=${token}`;
        const ws = new WebSocket(url);
        let welcomeMsg = null;

        // Attach message listener BEFORE open to catch early messages
        ws.on('message', function handler(raw) {
            const msg = JSON.parse(raw.toString());
            if (msg.type === 'welcome') {
                ws.removeListener('message', handler);
                welcomeMsg = msg;
                if (ws.readyState === WebSocket.OPEN) {
                    openSockets.push(ws);
                    resolve({ws, welcome: welcomeMsg});
                }
            }
        });

        ws.on('open', () => {
            // If welcome already arrived (unlikely but possible)
            if (welcomeMsg) {
                openSockets.push(ws);
                resolve({ws, welcome: welcomeMsg});
            }
            // Otherwise wait for the message handler above
            openSockets.push(ws);
        });

        ws.on('error', reject);

        setTimeout(() => reject(new Error('Connection timeout')), 5000);
    });
}

function connectWs(port, path, token) {
    return new Promise((resolve, reject) => {
        const url = `ws://${HOST}:${port}${path}?token=${token}`;
        const ws = new WebSocket(url);
        ws.on('open', () => {
            openSockets.push(ws);
            resolve(ws);
        });
        ws.on('error', reject);
    });
}

function closeWs(ws) {
    return new Promise((resolve) => {
        if (!ws || ws.readyState === WebSocket.CLOSED) return resolve();
        ws.on('close', resolve);
        ws.close();
        setTimeout(resolve, 1000); // Fallback
    });
}

describe('ws-bridge integration', () => {
    let httpServer;
    let port;
    const serverToken = 'test-server-token-1234567890abcdef';
    const channelToken = generateToken();
    const channelPath = '/test_channel';

    before(async () => {
        process.env.WEBMCP_SERVER_TOKEN = serverToken;

        await ensureConfigDir();
        setConfig({port: 0});

        // Set tokens AND persist to disk (verifyClientToken reloads from file)
        setToken(channelPath, channelToken);
        await saveAuthorizedTokens();

        httpServer = createHttpServer();
        createWsBridge(httpServer);

        await new Promise((resolve) => httpServer.listen(0, resolve));
        port = httpServer.address().port;
        setConfig({port});
    });

    after(async () => {
        clearChannelTimers();

        for (const ws of openSockets) {
            if (ws.readyState !== WebSocket.CLOSED) {
                ws.terminate();
            }
        }
        openSockets.length = 0;

        closeAllConnections();

        if (httpServer && httpServer.listening) {
            await new Promise((resolve) => httpServer.close(resolve));
        }
    });

    it('MCP client connects with valid server token', {timeout: 8000}, async () => {
        const {ws, welcome} = await connectAndWelcome(port, '/mcp', serverToken);
        assert.equal(welcome.channel, '/mcp');
        await closeWs(ws);
    });

    it('rejects MCP connection with invalid token', {timeout: 5000}, async () => {
        await assert.rejects(
            () => connectWs(port, '/mcp', 'wrong-token'),
            (err) => err.message.includes('401') || err.message.includes('Unexpected'),
        );
    });

    it('channel client connects with valid token', {timeout: 8000}, async () => {
        const {ws, welcome} = await connectAndWelcome(port, channelPath, channelToken);
        assert.equal(welcome.channel, channelPath);
        await closeWs(ws);
    });

    it('rejects channel connection with invalid token', {timeout: 5000}, async () => {
        await assert.rejects(
            () => connectWs(port, channelPath, 'wrong-token'),
            (err) => err.message.includes('401') || err.message.includes('Unexpected'),
        );
    });

    it('ping/pong works', {timeout: 8000}, async () => {
        const {ws} = await connectAndWelcome(port, channelPath, channelToken);

        ws.send(JSON.stringify({id: '1', type: 'ping'}));
        const pong = await waitForMessage(ws, 'pong');

        assert.equal(pong.id, '1');
        assert.ok(typeof pong.timestamp === 'number');
        await closeWs(ws);
    });

    it('tool registration and listing via MCP', {timeout: 10000}, async () => {
        const {ws: clientWs} = await connectAndWelcome(port, channelPath, channelToken);

        clientWs.send(JSON.stringify({
            type: 'registerTool',
            name: 'greet',
            description: 'Says hello',
            inputSchema: {type: 'object', properties: {name: {type: 'string'}}},
        }));
        await waitForMessage(clientWs, 'toolRegistered');

        const {ws: mcpWs} = await connectAndWelcome(port, '/mcp', serverToken);

        mcpWs.send(JSON.stringify({id: '2', type: 'listTools'}));
        const listResp = await waitForMessage(mcpWs, 'listToolsResponse');

        assert.ok(listResp.tools.length >= 1);
        const greetTool = listResp.tools.find(t => t.name.includes('greet'));
        assert.ok(greetTool, 'greet tool should be in list');

        await closeWs(clientWs);
        await closeWs(mcpWs);
    });

    it('tool call forwarding and response', {timeout: 10000}, async () => {
        const {ws: clientWs} = await connectAndWelcome(port, channelPath, channelToken);

        clientWs.send(JSON.stringify({
            type: 'registerTool',
            name: 'echo',
            description: 'Echoes input',
            inputSchema: {type: 'object', properties: {text: {type: 'string'}}},
        }));
        await waitForMessage(clientWs, 'toolRegistered');

        const {ws: mcpWs} = await connectAndWelcome(port, '/mcp', serverToken);

        const toolId = `${channelPath.slice(1)}-echo`;
        mcpWs.send(JSON.stringify({
            id: '10',
            type: 'callTool',
            tool: toolId,
            arguments: {text: 'hello'},
        }));

        const call = await waitForMessage(clientWs, 'callTool');
        assert.equal(call.tool, 'echo');
        assert.deepEqual(call.arguments, {text: 'hello'});

        clientWs.send(JSON.stringify({
            id: call.id,
            type: 'toolResponse',
            result: {content: [{type: 'text', text: 'hello back'}]},
        }));

        const resp = await waitForMessage(mcpWs, 'toolResponse');
        assert.equal(resp.id, '10');
        assert.deepEqual(resp.result, {content: [{type: 'text', text: 'hello back'}]});

        await closeWs(clientWs);
        await closeWs(mcpWs);
    });

    it('returns error for unknown message type', {timeout: 5000}, async () => {
        const {ws} = await connectAndWelcome(port, channelPath, channelToken);

        ws.send(JSON.stringify({type: 'unknownType'}));
        const err = await waitForMessage(ws, 'error');
        assert.ok(err.message.includes('Unknown message type'));

        await closeWs(ws);
    });
});
