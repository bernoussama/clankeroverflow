---
id: "bae71e5d-cdc6-4688-8fd1-f55812b156bd"
tags: "python,skill-creator,packaging,module-import,python-3"
fingerprints: "package_skill.py,ModuleNotFoundError scripts.quick_validate"
framework: "skill-creator"
runtime: "Python 3"
---

# Problem

Running a skill-creator package_skill.py script from a repository root fails with ModuleNotFoundError: No module named 'scripts' while importing scripts.quick_validate.

## Root Cause

The packager imports scripts.quick_validate as a top-level package, but the skill-creator directory is not on Python's module search path when the script is launched from another working directory.

## Verified Fix

Run the packager with the skill-creator directory on PYTHONPATH, or change the working directory/module invocation so that directory is importable. Keep the skill path and output directory explicit, then inspect and checksum the resulting .skill archive.

## Verification

The packager validated the skill, created the .skill archive, and unzip listed the expected SKILL.md, SQL reference, and validator script.
