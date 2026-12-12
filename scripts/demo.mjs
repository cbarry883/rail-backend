// demo.mjs — one command to see it all: start the API, seed real content, keep running.
//   npm run demo   ->  http://localhost:4000/radio.html  and  /feed.html
import { spawn } from "node:child_process";
const PORT = process.env.PORT || 4000;
const BASE = `http://localhost:${PORT}`;
const srv = spawn("node", ["src/server.js"], { stdio: ["ignore", "inherit", "inherit"], env: { ...process.env, PORT } });
async function waitHealthy(n = 40) {
  for (let i = 0; i < n; i++) {
    try { if ((await (await fetch(BASE + "/healthz")).json()).ok) return true; } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}
if (!(await waitHealthy())) { console.error("server did not start"); srv.kill(); process.exit(1); }
console.log("\n→ seeding demo content…");
await new Promise((res) => spawn("node", ["seed.mjs"], { stdio: "inherit", env: { ...process.env, BASE } }).on("exit", res));
console.log(`\n────────────────────────────────────────────`);
console.log(`  Rail Media is running.`);
console.log(`  Radio:  ${BASE}/radio.html`);
console.log(`  Feed:   ${BASE}/feed.html`);
console.log(`  API:    ${BASE}/v1/shows   ${BASE}/feed`);
console.log(`  (Ctrl-C to stop)`);
console.log(`────────────────────────────────────────────\n`);
process.on("SIGINT", () => { srv.kill(); process.exit(0); });
