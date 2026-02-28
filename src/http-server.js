import {createServer} from 'http';

/**
 * Create an HTTP server with CORS headers.
 * @param {object} [options]
 * @param {string} [options.corsOrigin='*'] — Access-Control-Allow-Origin value
 * @returns {import('http').Server}
 */
export function createHttpServer({corsOrigin = 'http://localhost'} = {}) {
    return createServer((req, res) => {
        res.setHeader('Access-Control-Allow-Origin', corsOrigin);
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

        if (req.method === 'OPTIONS') {
            res.writeHead(204);
            res.end();
            return;
        }

        res.writeHead(200, {'Content-Type': 'text/plain'});
        res.end('MCP WebSocket server is running');
    });
}
