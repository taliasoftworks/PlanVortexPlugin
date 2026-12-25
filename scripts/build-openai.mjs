/**
 * Builds the ZIP that is uploaded to OpenAI's plugin portal (platform.openai.com/plugins), from the
 * same skills the Claude plugin ships.
 *
 *     node scripts/build-openai.mjs          # writes dist/planvortex-openai-<version>.zip
 *
 * Why a build and not a second folder: the skills are written once for both directories (decision
 * 11 of PlanVortexServer/.claude/roadmaps/chatgpt.md), but the two manifests are different files
 * (trap 32). Claude reads planvortex/.claude-plugin/plugin.json and planvortex/.mcp.json; OpenAI
 * wants the portable layout at the root of what is uploaded: plugin.json, mcp.json, skills/ and
 * assets/. Its portal only converts a .claude-plugin/ folder for skills-only plugins, never for one
 * with a remote server. So openai/ holds OpenAI's two manifests and this script assembles the rest.
 *
 * The skills are copied with the few sentences that tell the user where to click IN CLAUDE replaced
 * by neutral ones, as OpenAI's guide for Claude plugins asks. Each replacement must match exactly the
 * number of times it is expected to: if a skill is reworded, the build stops instead of shipping a
 * sentence about Claude's Connectors tab to ChatGPT users. Touching planvortex/ itself is not an
 * option for this: every push there is a new version of the Claude plugin, with its own review.
 *
 * Before zipping it checks what the portal's final submission checks (limits, the four URLs, five
 * positive and three negative cases, the category list) so a typo is found here and not after an
 * upload. Nothing here talks to the network.
 */
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const CLAUDE_PLUGIN = join(root, "planvortex");
const OPENAI = join(root, "openai");
const OUT = join(root, "dist", "openai");

/** The sentences that only make sense in Claude, and what ChatGPT users read instead. */
const REPLACEMENTS = [
    {
        from: "in Claude, open the PlanVortex plugin, go to its **Connectors** tab and connect, signing in with their PlanVortex account.",
        to: "they connect it from the PlanVortex plugin's page, signing in with their PlanVortex account.",
        times: 3,
    },
    {
        from: "When PlanVortex is connected to Claude as a remote connector it cannot read files on the user's computer.",
        to: "PlanVortex runs on a remote server and cannot read files on the user's computer.",
        times: 1,
    },
];

/** OpenAI's category list, as the portal's validator names it (`plugin_category_unknown`). */
const CATEGORIES = [
    "Productivity",
    "Creativity",
    "Developer Tools",
    "Business & Operations",
    "Data & Analytics",
    "Communication",
    "Education & Research",
    "Security",
    "Finance",
    "Healthcare",
    "Travel",
    "Entertainment",
    "Other",
];

const problems = [];
const check = (condition, message) => {
    if (!condition) problems.push(message);
};
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const oneLine = (text) => typeof text === "string" && text.trim().length > 0 && !/[\r\n]/.test(text);

// ---------------------------------------------------------------------------------------------
// The manifests

const manifest = readJson(join(OPENAI, "plugin.json"));
const mcp = readJson(join(OPENAI, "mcp.json"));
const claudeManifest = readJson(join(CLAUDE_PLUGIN, ".claude-plugin", "plugin.json"));
const claudeMcp = readJson(join(CLAUDE_PLUGIN, ".mcp.json"));
const openai = manifest.extensions?.["com.openai"] ?? {};
const ui = openai.interface ?? {};

check(manifest.name === claudeManifest.name, `name "${manifest.name}" is not the Claude plugin's ("${claudeManifest.name}")`);
check(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(manifest.name ?? ""), "name: ASCII letters, digits, _ and -, at most 64");
check(/^\d+\.\d+\.\d+$/.test(manifest.version ?? ""), "version has to be a semantic version");
check(oneLine(ui.displayName) && ui.displayName.length <= 30, "displayName: one line, at most 30 characters");
check(oneLine(ui.shortDescription) && ui.shortDescription.length <= 30, `shortDescription: one line, at most 30 characters (has ${ui.shortDescription?.length})`);
check(typeof ui.longDescription === "string" && ui.longDescription.length > 0 && ui.longDescription.length <= 4000, "longDescription: at most 4000 characters");
check(oneLine(ui.developerName) && ui.developerName.length <= 80, "developerName: one line, at most 80 characters");
check(CATEGORIES.includes(ui.category), `category "${ui.category}" is not one of: ${CATEGORIES.join(", ")}`);
for (const key of ["websiteURL", "supportURL", "privacyPolicyURL", "termsOfServiceURL"]) {
    check(typeof ui[key] === "string" && ui[key].startsWith("https://") && ui[key].length <= 1024, `${key}: required for a remote MCP submission, https`);
}
const prompts = ui.defaultPrompt ?? [];
check(Array.isArray(prompts) && prompts.length <= 3, "defaultPrompt: at most three");
check(new Set(prompts.map((p) => p.trim().toLowerCase())).size === prompts.length, "defaultPrompt: they have to be different");
for (const prompt of prompts) check(oneLine(prompt) && prompt.length <= 128 && !prompt.includes("@"), `defaultPrompt too long or with an @mention: ${prompt}`);
for (const capability of ui.capabilities ?? []) check(oneLine(capability) && capability.length <= 120, `capability: ${capability}`);
check((ui.capabilities ?? []).length <= 20, "capabilities: at most 20");
for (const key of ["composerIcon", "logo"]) check(typeof ui[key] === "string" && ui[key].startsWith("./assets/"), `${key}: a ./assets/ path`);

const cases = openai.review?.test_cases ?? {};
check(cases.positive?.length === 5, `exactly five positive test cases (has ${cases.positive?.length ?? 0})`);
check(cases.negative?.length === 3, `exactly three negative test cases (has ${cases.negative?.length ?? 0})`);
for (const item of cases.positive ?? []) {
    check(item.description && item.prompt && item.tools_triggered && item.expected_behavior, `positive case incomplete: ${item.description}`);
}
for (const item of cases.negative ?? []) check(item.description && item.prompt, `negative case incomplete: ${item.description}`);
check(!("test_credentials" in (openai.review ?? {})) && !("reviewer_instructions" in (openai.review ?? {})), "reviewer credentials go in the portal, never in the ZIP");
check(typeof openai.publication?.release_notes === "string" && openai.publication.release_notes.length > 0, "release_notes are required at submission");
//The portal does not let you type it in the dashboard: without it in the ZIP, "Submit" refuses.
check(/^https:\/\/\S+$/.test(openai.review?.demo_recording_url ?? ""), "review.demo_recording_url: the walkthrough video, an https URL the reviewer can open (unlisted, not private)");

const servers = Object.entries(mcp.mcpServers ?? {});
check(servers.length === 1, "plugin-level test cases need exactly one MCP server");
const [serverName, server] = servers[0] ?? [];
const claudeUrl = claudeMcp.mcpServers?.[serverName]?.url;
//Trap 27: the same URL, byte for byte, everywhere. A slash of difference is another resource.
check(server?.url === claudeUrl, `the MCP URL (${server?.url}) is not the Claude plugin's (${claudeUrl})`);
check(server?.type === "streamable-http", "the portable mcp.json wants type streamable-http");
const auth = server?.extensions?.["com.openai"]?.auth;
check(auth?.type === "oauth" && auth.client?.mode === "provided" && auth.client?.clientId === "mcp-chatgpt", "auth: oauth with the provided client mcp-chatgpt");
//Since December 2026 the portal refuses a ZIP without both, even when discovery would find them. They
//are the realm's own: the issuer that /.well-known/oauth-protected-resource names.
const REALM_OIDC = "https://auth.planvortex.com/realms/PlanVortex/protocol/openid-connect";
check(auth?.authorizationUrl === `${REALM_OIDC}/auth` && auth?.tokenUrl === `${REALM_OIDC}/token`, `auth: authorizationUrl and tokenUrl are ${REALM_OIDC}/auth and /token`);
check(!JSON.stringify(mcp).includes("clientSecret"), "the client secret is typed in the portal, never in mcp.json");

// ---------------------------------------------------------------------------------------------
// The package

rmSync(OUT, { recursive: true, force: true });
const pkg = join(OUT, "planvortex");
mkdirSync(join(pkg, "assets"), { recursive: true });
writeFileSync(join(pkg, "plugin.json"), `${JSON.stringify(manifest, null, 4)}\n`);
writeFileSync(join(pkg, "mcp.json"), `${JSON.stringify(mcp, null, 4)}\n`);
cpSync(join(CLAUDE_PLUGIN, "LICENSE"), join(pkg, "LICENSE"));
//The same icon as the Claude listing: one source, so the two directories never drift apart.
cpSync(join(CLAUDE_PLUGIN, ".claude-plugin", "icon.png"), join(pkg, "assets", "icon.png"));
for (const key of ["composerIcon", "logo"]) check(existsSync(join(pkg, ui[key] ?? "")), `${key} points at a file that is not in the package: ${ui[key]}`);

const used = REPLACEMENTS.map(() => 0);
for (const skill of readdirSync(join(CLAUDE_PLUGIN, "skills"))) {
    const source = join(CLAUDE_PLUGIN, "skills", skill);
    const target = join(pkg, "skills", skill);
    cpSync(source, target, { recursive: true });
    const file = join(target, "SKILL.md");
    let text = readFileSync(file, "utf8");
    REPLACEMENTS.forEach((rule, index) => {
        const count = text.split(rule.from).length - 1;
        used[index] += count;
        text = text.split(rule.from).join(rule.to);
    });
    check(!/claude/i.test(text), `skills/${skill}/SKILL.md still mentions Claude: reword it or add a replacement here`);
    writeFileSync(file, text);
}
REPLACEMENTS.forEach((rule, index) => {
    check(used[index] === rule.times, `replacement matched ${used[index]} times, expected ${rule.times}: "${rule.from.slice(0, 60)}…"`);
});

if (problems.length > 0) {
    console.error(`\nThe package is not ready (${problems.length}):\n${problems.map((p) => `  - ${p}`).join("\n")}\n`);
    process.exit(1);
}

// ---------------------------------------------------------------------------------------------
// The ZIP, with the files at its root and forward slashes in the paths. Windows' own tar.exe writes a
// real ZIP with `-a`; PowerShell's Compress-Archive writes backslashes, and portals reject them.

const zip = join(root, "dist", `planvortex-openai-${manifest.version}.zip`);
rmSync(zip, { force: true });
const entries = readdirSync(pkg);
const windowsTar = "C:\\Windows\\System32\\tar.exe";
const result =
    process.platform === "win32" && existsSync(windowsTar)
        ? spawnSync(windowsTar, ["-a", "-c", "-f", zip, ...entries], { cwd: pkg, stdio: "inherit" })
        : spawnSync("zip", ["-r", "-X", zip, ...entries], { cwd: pkg, stdio: "inherit" });
if (result.status !== 0) {
    console.error("Could not write the ZIP.");
    process.exit(1);
}

const files = [];
const walk = (dir, prefix = "") => {
    for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path, `${prefix}${name}/`);
        else files.push(`${prefix}${name}`);
    }
};
walk(pkg);
console.log(`\n${zip}\n${files.map((f) => `  ${f}`).join("\n")}\n`);
