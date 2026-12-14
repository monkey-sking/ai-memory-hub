// `ai-memory-hub dream` — bounded incremental offline memory dreaming & consolidation.
//
// Contract shared with `amh compact` / `memory audit`:
//   * default is strictly DRY RUN (`--dry-run`) — touches 0 bytes on disk
//   * bounded incremental selection (startup + Top-N core + recent working)
//   * Stage 1 deterministic checks always run at zero LLM cost
//   * Stage 2 `--llm` queries the local OpenAI-compatible gateway and degrades gracefully
//   * `--apply` acquires the hub lock, runs the automatic backup strategy (unless
//     `--no-backup`), appends lifecycle operations to `memories/operations.jsonl`,
//     and rebuilds memory outputs — never mutating `memories/ledger.jsonl` directly.
//
// Dependency injection: this module never imports src/index.js.

import {
  getOption,
  hasFlag,
  parsePositiveIntegerOption
} from "../lib/cli.js";
import {
  applyDreamOperations,
  DEFAULT_DREAM_LIMIT,
  DEFAULT_DREAM_RECENT_DAYS,
  formatDreamReport,
  runDreamAnalysis
} from "../lib/memory-dream.js";

export async function dreamCommand(argv, deps) {
  const config = deps.loadConfig();

  const explicitDryRun = hasFlag(argv, "--dry-run");
  const apply = hasFlag(argv, "--apply") && !explicitDryRun;
  const asJson = hasFlag(argv, "--json");
  const llm = hasFlag(argv, "--llm");
  const wantBackup = !hasFlag(argv, "--no-backup");

  const limit = parsePositiveIntegerOption(getOption(argv, "--limit"), "--limit", {
    allowEmpty: true,
    defaultValue: DEFAULT_DREAM_LIMIT
  });
  const recentDays = parsePositiveIntegerOption(getOption(argv, "--recent-days"), "--recent-days", {
    allowEmpty: true,
    defaultValue: DEFAULT_DREAM_RECENT_DAYS
  });
  const project = getOption(argv, "--project") || "";
  const gatewayUrl = getOption(argv, "--gateway") || "";
  const model = getOption(argv, "--model") || "";

  const options = {
    apply,
    limit,
    recentDays,
    project,
    llm,
    ...(gatewayUrl ? { gatewayUrl } : {}),
    ...(model ? { model } : {})
  };

  // Run read-only analysis (Stage 1 + optional async Stage 2 LLM) before acquiring the hub lock.
  const ledger = deps.readLedger(config.memoryDir);
  const report = await runDreamAnalysis({ ledger, config, options });

  let backup = null;
  let applyOutcome = { appliedCount: 0, applied: [], rebuilt: false };

  if (apply) {
    deps.ensureHub(config.memoryDir);
    const result = deps.withHubLock(
      config.memoryDir,
      "memory-dream",
      () => {
        const freshLedger = deps.readLedger(config.memoryDir);
        const planned = report.plannedOperations || [];
        const backupRun =
          wantBackup && planned.length > 0
            ? deps.runAutomaticBackupStrategy(config, { trigger: "memory-dream" })
            : null;
        const outcome = applyDreamOperations({
          config,
          ledger: freshLedger,
          plannedOperations: planned,
          rebuildMemoryOutputs: deps.rebuildMemoryOutputs
        });
        return { backupRun, outcome };
      },
      config.sync?.lockStaleMs
    );
    backup = result.backupRun;
    applyOutcome = result.outcome;
  }

  const finalReport = {
    ...report,
    appliedCount: applyOutcome.appliedCount,
    appliedOperations: applyOutcome.applied,
    rebuilt: applyOutcome.rebuilt,
    backup,
    hint: apply
      ? null
      : "Dry run (0 bytes modified). Re-run with --apply to append lifecycle operations and rebuild outputs."
  };

  if (asJson) {
    console.log(JSON.stringify(finalReport, null, 2));
  } else {
    console.log(formatDreamReport(finalReport));
  }

  return finalReport;
}
