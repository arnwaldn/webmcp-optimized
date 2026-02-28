import {describe, it, before} from 'node:test';
import assert from 'node:assert/strict';
import {formatChannel, setConfig, CONFIG} from '../src/config.js';

describe('config', () => {
    describe('formatChannel', () => {
        it('replaces dots with underscores', () => {
            assert.equal(formatChannel('localhost:4797'), '/localhost_4797');
        });

        it('replaces colons with underscores', () => {
            assert.equal(formatChannel('192.168.1.1:8080'), '/192_168_1_1_8080');
        });

        it('handles simple strings', () => {
            assert.equal(formatChannel('test'), '/test');
        });

        it('handles multiple special characters', () => {
            assert.equal(formatChannel('a.b:c.d:e'), '/a_b_c_d_e');
        });
    });

    describe('setConfig', () => {
        it('sets config values', () => {
            setConfig({port: 5000, daemon: false});
            assert.equal(CONFIG.port, 5000);
            assert.equal(CONFIG.daemon, false);
        });

        it('overwrites existing values', () => {
            setConfig({port: 5000});
            setConfig({port: 6000});
            assert.equal(CONFIG.port, 6000);
        });

        it('preserves other values when setting new ones', () => {
            setConfig({port: 5000, daemon: true});
            setConfig({quit: true});
            assert.equal(CONFIG.port, 5000);
            assert.equal(CONFIG.quit, true);
        });
    });
});
