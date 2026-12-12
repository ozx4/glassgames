// Adds tasks to a hub's task list as fast as it can, in its own process: the concurrency test starts several.
//   node test/fixtures/local_writer.ts DIR WHO COUNT
import { LocalWork } from "../../src/project/local.ts";

const [dir, who, count] = process.argv.slice(2);
const work = new LocalWork(dir, who);
for (let i = 0; i < Number(count); i++) await work.open(`${who} task ${i}`, ["repo:test"]);
