/**
 * WebMCP Entry Point
 *
 * Orchestrates the WebSocket bridge server and MCP stdio server.
 * All logic is delegated to focused modules:
 *   - cli.js        — CLI argument parsing
 *   - daemon.js     — PID management, daemonize
 *   - http-server.js — HTTP server with CORS
 *   - ws-bridge.js  — WebSocket bridge (channels, registries, routing)
 *   - server.js     — MCP stdio server (Claude Code interface)
 *   - tokens.js     — Token management
 *   - config.js     — Configuration
 */

import {runMcpServer} from './server.js';
import {
    clearTokens,
    generateNewRegistrationToken,
    generateToken,
    loadAuthorizedTokens,
    saveAuthorizedTokens,
    saveServerTokenToEnv,
} from './tokens.js';
import {CONFIG, HOST, SERVER_TOKEN, ensureConfigDir} from './config.js';
import {initConfig} from './cli.js';
import {isServerRunning, savePid, removePid, daemonize} from './daemon.js';
import {createHttpServer} from './http-server.js';
import {createWsBridge, closeAllConnections} from './ws-bridge.js';

let serverToken = SERVER_TOKEN;

// --- Main ---

async function main() {
    await ensureConfigDir();
    await loadAuthorizedTokens();
    await initConfig();

    const serverStatus = await isServerRunning();

    // --- Handle one-shot commands ---

    if (CONFIG.cleanTokens) {
        console.log('Removing all authorized tokens...');
        clearTokens();
        await saveAuthorizedTokens();
        console.log('All tokens have been removed.');
        if (serverStatus.running) {
            console.log(`Server running with PID ${serverStatus.pid}. Restart to apply.`);
        }
        process.exit(0);
    }

    if (CONFIG.quit) {
        if (serverStatus.running) {
            console.log(`Stopping server with PID: ${serverStatus.pid}`);
            try {
                process.kill(serverStatus.pid, 'SIGTERM');
                console.log('Server stopped successfully');
            } catch (error) {
                console.error('Error stopping server:', error);
            }
        } else {
            console.log('No running server found');
        }
        process.exit(0);
    }

    if (CONFIG.newToken) {
        const encodedData = await generateNewRegistrationToken();
        console.log(`\nCONNECTION TOKEN (paste this in your web client):`);
        console.log(`${encodedData}\n`);
        if (serverStatus.running) {
            process.exit(0);
        }
    }

    // --- Ensure server token exists ---

    if (!serverToken) {
        serverToken = generateToken();
        await saveServerTokenToEnv(serverToken);
    }

    // --- Check for existing instance ---

    if (serverStatus.running) {
        console.error(`Server already running with PID: ${serverStatus.pid}`);
        if (CONFIG.startMCP) {
            return; // Fall through to MCP startup below
        }
        process.exit(0);
    }

    // --- Daemonize if needed ---

    if (CONFIG.daemon && !process.argv.includes('--forked')) {
        process.argv.push('--forked');
        return daemonize();
    }

    // --- Start the server ---

    await savePid();

    const httpServer = createHttpServer({
        corsOrigin: process.env.WEBMCP_CORS_ORIGINS || 'http://localhost',
    });
    createWsBridge(httpServer);

    const PORT = CONFIG.port;
    httpServer.listen(PORT, () => {
        console.error(`WebSocket server running at http://${HOST}:${PORT}`);
        console.error(`MCP client token: ${serverToken}`);
        console.error(`MCP client URL: ws://${HOST}:${PORT}/mcp?token=${serverToken}`);
    });

    // --- Graceful shutdown ---

    const shutdown = async (signal) => {
        console.error(`\nReceived ${signal}. Shutting down gracefully...`);
        await saveAuthorizedTokens();
        closeAllConnections();
        httpServer.close(async () => {
            console.error('HTTP server closed');
            await removePid();
            process.exit(0);
        });
    };

    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));

    // Windows: enable CTRL+C on raw stdin when running in a TTY
    if (process.platform === 'win32' && process.stdin.isTTY && typeof process.stdin.setRawMode === 'function') {
        process.stdin.setRawMode(true);
        process.stdin.resume();
        process.stdin.on('data', (data) => {
            if (data.length === 1 && data[0] === 0x03) {
                shutdown('CTRL+C');
            }
        });
    }
}

// --- Execute ---

main().catch((error) => {
    console.error('Error in main:', error);
    process.exit(1);
}).then(() => {
    if (CONFIG.startMCP) {
        setTimeout(() => {
            console.error('Starting MCP Server');
            runMcpServer(serverToken).catch((error) => {
                console.error('Fatal error in MCP server:', error);
                process.exit(1);
            });
        }, 100);
    }
});
