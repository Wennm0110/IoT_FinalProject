import { dashboardOptions, startDashboard } from "./dashboard.js";
import { labConfig } from "./onem2m.js";

async function main() {
  if (process.env.IPE_ENV_FILE) process.loadEnvFile(process.env.IPE_ENV_FILE);
  const dashboard = await startDashboard(labConfig(), dashboardOptions());
  console.log(`照護介面已啟動 ${dashboard.address}`);
  process.once("SIGINT", dashboard.close);
  process.once("SIGTERM", dashboard.close);
}

main().catch(error => {
  console.error(`照護介面啟動失敗，請先確認 ACME CSE 與 IPE 已啟動。\n${error.message}`);
  process.exitCode = 1;
});
