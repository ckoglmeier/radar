import { reportReadIdentity } from '../db/index.js';
import { scopedReportRead } from '../db/read-scope.js';
export { withReportReadScope } from '../db/read-scope.js';
export async function memoReportRead(name, args, load) {
  return scopedReportRead(await reportReadIdentity(), name, args, load);
}
