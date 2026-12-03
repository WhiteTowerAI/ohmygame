(async () => {
  const { acquireProfileOwnership } =
    await import("../../src/daemon/profile-ownership.ts");
  const { DatabaseSync } = await import("node:sqlite");
  const { stopWhenParentLeaves } =
    await import("../../src/daemon/process-lifecycle.ts");
  const directories = process.argv.slice(2);
  // Stands in for the daemon: a hung shutdown still ends at the deadline.
  const parentMode = directories[0]?.startsWith("--parent-") ? directories.shift() : undefined;
  let release;
  try {
    if (directories[0] === "--reader") {
      const database = new DatabaseSync(directories[1]);
      database.exec("BEGIN; SELECT * FROM sqlite_master");
      release = () => { if (database.isOpen) database.close(); };
    } else {
      const exec = DatabaseSync.prototype.exec;
      DatabaseSync.prototype.exec = function (sql) {
        if (sql === "BEGIN EXCLUSIVE") process.send({ status: "attempting" });
        return exec.call(this, sql);
      };
      release = acquireProfileOwnership(directories);
    }
    // Like the daemon's server, keep running after the channel closes.
    if (parentMode) setInterval(() => {}, 60_000);
    if (parentMode === "--parent-closes")
      stopWhenParentLeaves(() => process.exit(0));
    if (parentMode === "--parent-hangs")
      stopWhenParentLeaves(() => new Promise(() => {}), { deadlineMs: 200 });
    // The channel closes before the daemon gets to listen for it.
    if (parentMode === "--parent-gone")
      return process.send({ status: "owned" }, () => {
        process.disconnect();
        stopWhenParentLeaves(() => process.exit(0), { expected: true });
      });
    process.send({ status: "owned" });
  } catch (error) {
    process.send({ status: "rejected", message: error.message }, () =>
      process.exit(1),
    );
    return;
  }
  process.on("message", (message) => {
    if (message === "close") {
      release();
      release(); // Release is idempotent.
      process.exit(0);
    }
  });
})().catch((error) => {
  process.send?.({ status: "failed", message: error.message }, () =>
    process.exit(1),
  );
});
