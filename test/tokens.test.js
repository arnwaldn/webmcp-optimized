import {describe, it} from 'node:test';
import assert from 'node:assert/strict';
import {
    generateToken,
    getToken,
    setToken,
    deleteToken,
    clearTokens,
} from '../src/tokens.js';

describe('tokens', () => {
    describe('generateToken', () => {
        it('returns a 32-character hex string', () => {
            const token = generateToken();
            assert.equal(token.length, 32);
            assert.match(token, /^[0-9a-f]{32}$/);
        });

        it('generates unique tokens', () => {
            const tokens = new Set(Array.from({length: 10}, () => generateToken()));
            assert.equal(tokens.size, 10);
        });
    });

    describe('token CRUD', () => {
        it('set and get a token', () => {
            setToken('/test-channel', 'abc123');
            assert.equal(getToken('/test-channel'), 'abc123');
        });

        it('returns undefined for missing token', () => {
            assert.equal(getToken('/nonexistent'), undefined);
        });

        it('deletes a token', () => {
            setToken('/to-delete', 'xyz');
            deleteToken('/to-delete');
            assert.equal(getToken('/to-delete'), undefined);
        });

        it('clears all tokens', () => {
            setToken('/a', '1');
            setToken('/b', '2');
            clearTokens();
            assert.equal(getToken('/a'), undefined);
            assert.equal(getToken('/b'), undefined);
        });
    });
});
