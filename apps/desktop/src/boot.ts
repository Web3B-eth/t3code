// LaunchServices can replace HOME in LSEnvironment. Set it before main snapshots
// os.homedir() for the profile lock and the backend's inherited environment.
const forkHome = process.env.T3CODE_FORK_HOME;
if (forkHome) {
  if (!forkHome.startsWith("/") || forkHome !== `${process.env.T3CODE_HOME}/home`) {
    throw new Error("Invalid Fork desktop home");
  }
  process.env.HOME = forkHome;
  delete process.env.T3CODE_FORK_HOME;
}

require("./compileCache.cjs");
require("./main.cjs");
