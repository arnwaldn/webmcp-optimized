import {describe, it, afterEach} from 'node:test';
import assert from 'node:assert/strict';
import {createHttpServer} from '../src/http-server.js';

describe('http-server', () => {
    let server;

    afterEach(() => {
        if (server && server.listening) {
            server.close();
            server = null;
        }
    });

    it('creates an HTTP server that responds with 200', async () => {
        server = createHttpServer();
        await new Promise((resolve) => server.listen(0, resolve));

        const port = server.address().port;
        const res = await fetch(`http://localhost:${port}`);

        assert.equal(res.status, 200);
        const text = await res.text();
        assert.equal(text, 'MCP WebSocket server is running');
    });

    it('sets CORS headers', async () => {
        server = createHttpServer({corsOrigin: 'http://example.com'});
        await new Promise((resolve) => server.listen(0, resolve));

        const port = server.address().port;
        const res = await fetch(`http://localhost:${port}`);

        assert.equal(res.headers.get('access-control-allow-origin'), 'http://example.com');
        assert.equal(res.headers.get('access-control-allow-methods'), 'GET, POST, OPTIONS');
    });

    it('handles preflight OPTIONS with 204', async () => {
        server = createHttpServer();
        await new Promise((resolve) => server.listen(0, resolve));

        const port = server.address().port;
        const res = await fetch(`http://localhost:${port}`, {method: 'OPTIONS'});

        assert.equal(res.status, 204);
    });

    it('defaults CORS origin to http://localhost', async () => {
        server = createHttpServer();
        await new Promise((resolve) => server.listen(0, resolve));

        const port = server.address().port;
        const res = await fetch(`http://localhost:${port}`);

        assert.equal(res.headers.get('access-control-allow-origin'), 'http://localhost');
    });
});
