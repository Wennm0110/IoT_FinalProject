import { carePaths, labConfig, registerApp, requestIdIsValid, submitOff, appClient } from "./onem2m.js";

async function main() {
  const [command, id] = process.argv.slice(2);
  if (process.env.IPE_ENV_FILE) process.loadEnvFile(process.env.IPE_ENV_FILE);
  const config = labConfig();
  const cse = appClient(config);
  const paths = carePaths(config.name);
  await registerApp(cse);
  let output;
  switch (command) {
    case "off": {
      const received = await submitOff(cse, paths, id);
      output = { requestId: id, cseAccepted: received.created, requestResource: received.resource.rn };
      break;
    }
    case "result": {
      if (!requestIdIsValid(id)) throw new Error("Pass the request ID after 'result'");
      const result = await cse.find(`${paths.results}/result-${id}`, "m2m:cin");
      const pending = result ?? await cse.find(`${paths.results}/pending-${id}`, "m2m:cin");
      output = pending ? JSON.parse(pending.con) : { requestId: id, phase: "not-processed" };
      break;
    }
    case "status":
      output = await cse.get(paths.status, "care:cmdSt");
      break;
    case "events": {
      const container = await cse.get(`${paths.events}?rcn=4`, "m2m:cnt");
      output = (container["m2m:cin"] ?? []).map(resource => JSON.parse(resource.con));
      break;
    }
    case "temperature":
      output = await cse.get(paths.temperature, "care:temp");
      break;
    default:
      throw new Error("Usage: npm run app -- off <id> | result <id> | status | events | temperature");
  }
  console.log(JSON.stringify(output, null, 2));
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
