import {setConfig, configureMcpClient} from './config.js';

/**
 * Parse command-line arguments into a config object.
 * @returns {Promise<object>}
 */
export async function parseArgs() {
    const args = process.argv.slice(2);
    let port = 4797;
    let quit = false;
    let newToken = false;
    let startMCP = false;
    let docker = false;
    let cleanTokens = false;
    let daemon = true;

    for (let i = 0; i < args.length; i++) {
        const arg = args[i];

        switch (arg) {
            case '-h':
            case '--help':
                showHelp();
                process.exit(0);
                break;

            case '-p':
            case '--port':
                if (i + 1 >= args.length) {
                    console.error('Error: Port option requires a value');
                    showHelp();
                    process.exit(1);
                }
                port = parseInt(args[++i], 10);
                if (isNaN(port) || port < 1 || port > 65535) {
                    console.error('Error: Port must be a number between 1 and 65535');
                    showHelp();
                    process.exit(1);
                }
                break;

            case '--config':
                if (i + 1 >= args.length) {
                    console.error('Error: Config option requires a MCP client type or path to JSON');
                    showHelp();
                    process.exit(1);
                }
                await configureMcpClient(args[++i]);
                break;

            case '-q':
            case '--quit':
                quit = true;
                break;

            case '-n':
            case '--new':
                newToken = true;
                break;

            case '-m':
            case '--mcp':
                startMCP = true;
                break;

            case '-d':
            case '--docker':
                docker = true;
                break;

            case '-c':
            case '--clean':
                cleanTokens = true;
                break;

            case '-f':
            case '--foreground':
                daemon = false;
                break;

            case '--forked':
                // Internal flag for the forked child — no action needed
                break;

            default:
                console.error(`Error: Unknown option: ${arg}`);
                showHelp();
                process.exit(1);
        }
    }

    return {port, quit, newToken, cleanTokens, daemon, startMCP, docker};
}

function showHelp() {
    console.log(`
Usage: node websocket-server.js [options]

Options:
  --config <client|path>    Update MCP client configuration to add WebMCP
  -p, --port <number>       Specify the port number (default: 4797)
  -h, --help                Display this help message
  -q, --quit                Stop the running server
  -n, --new                 Generate a new token for client registration
  -c, --clean               Remove all authorized tokens
  -f, --foreground          Run in foreground (don't daemonize)
  -m, --mcp                 Start as MCP stdio server (used in MCP client config)
  -d, --docker              Tell the MCP client that WebMCP is running in Docker

Use --new to generate a registration token for website clients.
Use --clean to remove all authorized tokens and start fresh.
`);
}

/**
 * Parse args, apply to global CONFIG, and return it.
 */
export async function initConfig() {
    const config = await parseArgs();
    setConfig(config);
    return config;
}
