'use strict';
// Loaded by go-local into every service it starts (NODE_OPTIONS --require). In the app process
// only ("node dist/apps/<service>/main", not yarn, nest or the compiler around it), it sets
// go-local's defaults (lib/defaults.cjs, passed as GO_LOCAL_DEFAULTS) in the environment. That
// is after OpenBao (envconsul) and before the app reads its config, which then loads
// gowish-api-v2's .env on top: a value in .env still wins.
if (/[\\/]apps[\\/][^\\/]+[\\/]/.test(process.argv[1] ?? '') && process.env.GO_LOCAL_DEFAULTS) {
  try {
    Object.assign(process.env, JSON.parse(process.env.GO_LOCAL_DEFAULTS));
  } catch {}
}
