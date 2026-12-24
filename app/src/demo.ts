// Dev-only screen presets for the mock bridge: open the app at
// http://localhost:1420/#demo=<name> to land in a given state.
//   main · commit · picker · prompt · hostkey · password · upload · connecting
//   error-connect · nohosts · merge · detached · empty · binary · huge
//   closed · push-error · branch · search · codesearch (add &codeslow, &codemore, &codetimeout or &oldserver) · discard · loading · wide
//   menu · about · bigdiff · connect (add &update to show the update card)
//   reflog
//   merge-options · patch-apply (add &oldserver for a server program without them)
//   prreview (a pull request's changed files with line comments)
// bisect · bisect-done (add "&clean" to any preset for a tree with nothing uncommitted)
// Add "&repos" (two connected accounts for the Clone dialog list) and "&repoerr" (list reads fail until 다시 시도).
// Add "&manyhosts" (20 ssh config hosts, for the connect screen's filter and 모두 보기).
// Add "&dark" or "&light" to force a theme, "&photos" to show the sample profile photos.
import { isTauri } from "./bridge";

export interface Demo {
  name: string;
}

function parse(): Demo | null {
  if (isTauri) return null;
  const m = /demo=([\w-]+)/.exec(location.hash);
  return m ? { name: m[1] } : null;
}

export const demo = parse();
export const isDemo = (...names: string[]) => !!demo && names.includes(demo.name);
