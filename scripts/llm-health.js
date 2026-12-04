const { loadConfig } = require("../lib/config");
const { createPool } = require("../lib/llm-pool");
const { publicError } = require("../lib/errors");

async function main() {
    const config = loadConfig().llm;
    const pool = createPool({ ...config, endpoints: config.endpoints || [config.endpoint] }, { logger() {} });
    try {
        await pool.check();
        const servers = pool.status();
        console.log(JSON.stringify({ model: config.model, servers }, null, 2));
        if (!servers.some((server) => server.healthy)) process.exitCode = 1;
    } finally { pool.close(); }
}
main().catch((error) => { console.error(publicError(error).message); process.exitCode = 1; });
