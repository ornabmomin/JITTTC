import { createServer } from "./server.js";
import { createLiveSource } from "./live.js";
import { NTAS, TTC_LIVE } from "./config.js";

const live = TTC_LIVE ? createLiveSource({ ntas: NTAS }) : null;
live?.warm();

const port = process.env.PORT || 3000;
const server = createServer({ live }).listen(port, () =>
  console.log(`commute service listening on :${port}`),
);

// Node as PID 1 in a container ignores SIGTERM by default, so `docker stop`
// would otherwise wait out its timeout and SIGKILL us.
for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, () => {
    server.close(() => process.exit(0));
    server.closeIdleConnections();
    setTimeout(() => process.exit(0), 5000).unref();
  });
}
