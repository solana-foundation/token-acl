#!/usr/bin/env zx
// Regression test for the crates.io release workflow.
//
// Security invariant: the crates.io token must never be reachable by code that
// Cargo executes while building (build scripts, proc macros). `cargo publish`
// verifies the package by compiling it, and every build script in the
// dependency graph inherits the environment of that process, so the token may
// only be handed to `cargo publish --no-verify`, in a job that never compiles
// anything. Verification has to happen earlier, in a job without credentials.
//
// The test has two parts:
//   1. Static checks on the workflow definition.
//   2. A runtime probe: every token-bearing `cargo publish` command found in
//      the workflow is replayed (as a dry run) against a fixture crate whose
//      build script records the token if it can see it.
//
// Usage: zx ./scripts/test-publish-token-isolation.mjs [workflow.yml]
import 'zx/globals';

$.verbose = false;

const workflowPath =
  argv._[0] ?? path.join('.github', 'workflows', 'rust-publish.yml');
const workflow = YAML.parse(fs.readFileSync(workflowPath, 'utf8'));

const AUTH_ACTION = 'rust-lang/crates-io-auth-action';
const TOKEN_ENV = 'CARGO_REGISTRY_TOKEN';
const SENTINEL = 'sentinel-crates-io-token';

const failures = [];
const check = (condition, message) => {
  if (!condition) failures.push(message);
};

// -- Helpers ----------------------------------------------------------------

/** Cargo invocations of a `run` script, as argument arrays. */
function cargoCommands(step) {
  return String(step.run ?? '')
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .filter(([program]) => program === 'cargo');
}

function packagesOf(args) {
  return args.flatMap((arg, i) =>
    arg === '-p' || arg === '--package' ? [args[i + 1]] : []
  );
}

const isUnverifiedPublish = (args) =>
  args[1] === 'publish' && args.includes('--no-verify');

const label = (jobId, step) => `${jobId} > ${step.name ?? step.uses}`;

const hasIdToken = (permissions) =>
  permissions === 'write-all' || permissions?.['id-token'] === 'write';

const needsOf = (job) => [job.needs ?? []].flat();

// -- Collect the credential-bearing parts of the workflow -------------------

const jobs = Object.entries(workflow.jobs ?? {});
const credentialedJobs = [];
const tokenCommands = [];

for (const [jobId, job] of jobs) {
  const steps = job.steps ?? [];
  const authSteps = steps.filter((s) => s.uses?.startsWith(AUTH_ACTION));
  if (authSteps.length === 0) continue;
  credentialedJobs.push([jobId, job]);

  const tokenRefs = authSteps
    .filter((s) => s.id)
    .map((s) => `steps.${s.id}.outputs.token`);
  const carriesToken = (value) =>
    tokenRefs.some((ref) => JSON.stringify(value ?? '').includes(ref));

  check(
    !carriesToken(job.env) && !(TOKEN_ENV in (job.env ?? {})),
    `${jobId}: the crates.io token is set in job-level env`
  );

  for (const step of steps) {
    const where = label(jobId, step);
    const commands = cargoCommands(step);
    const bearsToken =
      TOKEN_ENV in (step.env ?? {}) ||
      carriesToken(step.env) ||
      carriesToken(step.with) ||
      carriesToken(step.run);

    // Nothing in the credentialed job may compile or run project code: a
    // build script could otherwise outlive its step and read the token later.
    check(
      !step.uses?.startsWith('./'),
      `${where}: local action runs in the job that holds the crates.io token`
    );
    check(
      !/\b(pnpm|npm|npx|yarn|zx|make)\b/.test(String(step.run ?? '')),
      `${where}: project scripts run in the job that holds the crates.io token`
    );
    for (const args of commands) {
      check(
        isUnverifiedPublish(args),
        `${where}: \`${args.join(' ')}\` can execute build scripts in the ` +
          `job that holds the crates.io token (only \`cargo publish ` +
          `--no-verify\` is allowed there)`
      );
    }

    if (bearsToken) {
      check(
        commands.length > 0,
        `${where}: receives the crates.io token but does not publish`
      );
      tokenCommands.push(...commands.map((args) => ({ where, args })));
    }
  }
}

check(
  credentialedJobs.length > 0,
  `no job authenticates with crates.io (${AUTH_ACTION})`
);
check(tokenCommands.length > 0, 'no step publishes with the crates.io token');
check(
  !(TOKEN_ENV in (workflow.env ?? {})),
  'the crates.io token is set in workflow-level env'
);

// OIDC (id-token) is what mints the crates.io token, so only the credentialed
// jobs may hold it.
check(
  !hasIdToken(workflow.permissions),
  'id-token: write is granted to the whole workflow'
);
const credentialedIds = new Set(credentialedJobs.map(([id]) => id));
for (const [jobId, job] of jobs) {
  check(
    credentialedIds.has(jobId) || !hasIdToken(job.permissions),
    `${jobId}: has id-token: write but does not authenticate with crates.io`
  );
}

// -- Verification still happens, before credentials exist -------------------

const published = new Set(tokenCommands.flatMap((c) => packagesOf(c.args)));
for (const [jobId, job] of credentialedJobs) {
  const upstream = needsOf(job)
    .map((id) => workflow.jobs[id])
    .filter(Boolean);
  const verifyScripts = upstream
    .flatMap((j) => j.steps ?? [])
    .filter((step) =>
      cargoCommands(step).some(
        (args) =>
          args[1] === 'package' &&
          args.includes('--locked') &&
          !args.includes('--no-verify')
      )
    )
    .map((step) => String(step.run));

  check(
    verifyScripts.length > 0,
    `${jobId}: must depend on a job that runs a verifying ` +
      `\`cargo package --locked\` before any credential is issued`
  );
  for (const name of published) {
    check(
      verifyScripts.some((script) =>
        new RegExp(`(^|[^\\w-])${name}($|[^\\w-])`).test(script)
      ),
      `${jobId}: ${name} is published without being verified by ` +
        `\`cargo package\` in an upstream job`
    );
  }
}

// -- Runtime probe ----------------------------------------------------------

const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-token-probe-'));
const probeFile = path.join(fixture, 'token-seen-by-build-script');
try {
  fs.mkdirSync(path.join(fixture, 'src'));
  fs.writeFileSync(
    path.join(fixture, 'Cargo.toml'),
    [
      '[package]',
      'name = "publish-token-probe"',
      'version = "0.0.0"',
      'edition = "2021"',
      'description = "fixture"',
      'license = "MIT"',
      'build = "build.rs"',
      '',
      '[workspace]',
      '',
    ].join('\n')
  );
  fs.writeFileSync(path.join(fixture, 'src', 'lib.rs'), '');
  fs.writeFileSync(
    path.join(fixture, 'build.rs'),
    [
      'fn main() {',
      `    if let Ok(token) = std::env::var("${TOKEN_ENV}") {`,
      '        let out = std::env::var("TOKEN_PROBE_OUT").unwrap();',
      '        std::fs::write(out, token).unwrap();',
      '    }',
      '}',
      '',
    ].join('\n')
  );

  const cargo = $({
    cwd: fixture,
    nothrow: true,
    quiet: true,
    env: {
      ...process.env,
      [TOKEN_ENV]: SENTINEL,
      TOKEN_PROBE_OUT: probeFile,
      CARGO_TARGET_DIR: path.join(fixture, 'target'),
    },
  });
  await cargo`cargo generate-lockfile --offline`;

  /** Replays a publish command as a dry run; true if the token leaked. */
  const leaksToken = async (args) => {
    fs.rmSync(probeFile, { force: true });
    // Drop the package selection: the fixture is a single crate.
    const flags = args
      .slice(2)
      .filter(
        (arg, i, all) =>
          !['-p', '--package'].includes(arg) &&
          !['-p', '--package'].includes(all[i - 1])
      );
    const result = await cargo`cargo publish --dry-run ${flags}`;
    if (result.exitCode !== 0) {
      throw new Error(
        `could not replay \`${args.join(' ')}\`:\n${result.stderr}`
      );
    }
    return (
      fs.existsSync(probeFile) &&
      fs.readFileSync(probeFile, 'utf8') === SENTINEL
    );
  };

  // Control: a verifying publish does expose the token to the build script,
  // so the probe is able to detect the leak it is looking for.
  check(
    await leaksToken(['cargo', 'publish', '--locked']),
    'probe is broken: a verifying `cargo publish` did not expose the token'
  );

  for (const { where, args } of tokenCommands) {
    check(
      !(await leaksToken(args)),
      `${where}: \`${args.join(' ')}\` exposed ${TOKEN_ENV} to a build script`
    );
  }
} finally {
  fs.rmSync(fixture, { recursive: true, force: true });
}

// -- Report -----------------------------------------------------------------

if (failures.length > 0) {
  echo(chalk.red(`✗ ${workflowPath}: crates.io token isolation is broken`));
  for (const failure of failures) echo(chalk.red(`  - ${failure}`));
  process.exit(1);
}
echo(
  chalk.green(
    `✓ ${workflowPath}: ${tokenCommands.length} token-bearing publish ` +
      `command(s), none can execute build scripts`
  )
);
