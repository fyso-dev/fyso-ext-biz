import {join} from "node:path";
import {mkdtempSync} from "node:fs";
import {tmpdir} from "node:os";
import {bizFetch, type Project, state} from "./helpers";
const {loadConfig, login, approve} = require("../../../tests/contract/real-biz.cjs");

export const config = () => loadConfig({BIZ_CONTRACT_URL: state.biz, BIZ_CONTRACT_CREDENTIALS: process.env.E2E_CREDENTIALS_FILE});

// Provision the project's own agent identity with a real MCP grant. The browser's profile
// login is a separate consent. Other test personas keep both grants outside project data.
export async function persona(key: string, project: Project, {isolated = false, profile = true, agent = true} = {}) {
  const stack = config();
  const data = isolated ? mkdtempSync(join(process.env.E2E_WORK || tmpdir(), "persona-")) : join(project.dir, ".data");
  const env = {FYSO_PROJECT: project.name, FYSO_BIZ_URL: state.biz, FYSO_DATA: data, FYSO_BIZ_ACCESS_ORGANIZATION: state.org};
  const ext = (file: string) => require(join(project.dir, "extensions/biz", file + ".cjs"));
  const auth = ext("auth").store({env});
  const cookies = await login(stack, key);
  const callback = project.panel.replace("//panel.", "//biz.") + "/callback";
  let mcp: any;
  if (agent) {
    const pendingAgent = await auth.begin(callback);
    await auth.finish(pendingAgent, await approve(stack, cookies, pendingAgent.url, pendingAgent));
    mcp = ext("biz").client(state.biz, await auth.accessToken(), bizFetch, {oauth: true});
  }
  let profileToken: string | undefined;
  if (profile) {
    const pending = await auth.beginProfile(`http://localhost:${project.port + 5}/callback`);
    const grant = await auth.finishProfile(pending, await approve(stack, cookies, pending.url, pending));
    auth.saveProfile(grant);
    profileToken = grant.accessToken;
  }
  const access = () => ext("project-access").projectAccess({env, root: project.dir});
  return {mcp, report: () => access().report(profileToken)};
}
