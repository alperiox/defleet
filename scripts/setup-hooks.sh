#!/bin/sh
# Points this clone at the versioned hooks in .githooks (secret scan before commit, public-export audit before push).
git config core.hooksPath .githooks && echo "git hooks enabled (.githooks)"
command -v gitleaks >/dev/null 2>&1 || echo "note: install gitleaks (brew install gitleaks) or the commit scan is skipped"
