'use strict';
// Loaded by go-local into every service it starts (NODE_OPTIONS --require), and by you into a
// service you start yourself (go-local --exclude prints the command). In the app process only
// ("node dist/apps/<service>/main", not yarn, nest or the compiler around it), it sets go-local's
// defaults (lib/defaults.cjs; go-local passes them as GO_LOCAL_DEFAULTS) in the environment. That
// is after OpenBao (envconsul) and before the app reads its config, which then loads
// gowish-api-v2's .env on top: a value in .env still wins.
if (/[\\/]apps[\\/][^\\/]+[\\/]/.test(process.argv[1] ?? '')) {
  try {
    const defaults = process.env.GO_LOCAL_DEFAULTS
      ? JSON.parse(process.env.GO_LOCAL_DEFAULTS)
      : require('../lib/defaults.cjs').environment();
    Object.assign(process.env, defaults);
  } catch {}
}
