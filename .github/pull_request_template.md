## Summary

<!-- Briefly explain what this pull request changes and why. -->

Fixes #

## Checklist

- [ ] `bash scripts/check.sh` passes (typecheck, TypeScript tests, Python tests)
- [ ] `npm run build` succeeds
- [ ] Added or updated tests covering the change
- [ ] If changing the runtime or journal format, updated both TypeScript and Python implementations and verified cross-runtime parity
- [ ] If changing the analyzer (`src/analyze.ts`), ran `npx tsx scripts/plan-diff.ts` and `npx tsx scripts/audit-plans.ts` and reviewed every changed plan
- [ ] Documentation updated where behavior or CLI flags changed
- [ ] No secrets, tokens, or unintended changes to `examples/todo-api/`
