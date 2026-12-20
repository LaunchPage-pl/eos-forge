# Contributing conventions (CONTRIBUTING)

## Documentation language

All user and developer documentation in this repository must be written in
**English**. This applies in particular to:

- `*.md` files in the root directory and in `docs/`;
- comments in configuration files and shell scripts;
- descriptions in `README.md`, `IMPLEMENTATION.md`, `ARCHITECTURE.md`,
  `ABI.md`, `LICENSES.md`, `THIRD_PARTY_LICENSES.md`;
- help files in `examples/` and `tests/`.

Documentation in other languages is not allowed, except for proper names,
technical identifiers and quoted license text.

## Code language

All source code (C3 sources, JavaScript, NASM, build configuration) must be
written in **English**. This applies in particular to:

- names of variables, functions, structs, enums and constants in `src/*.c3`;
- identifiers in `js/*.js`;
- labels and instructions in `*.asm`;
- keys in `*.json` files (config, package, project);
- comments in source code.

Code in other languages is not allowed.

## Summary

| Element | Required language |
|---------|-------------------|
| Documentation (`*.md`) | English |
| Source code (`*.c3`, `*.js`, `*.asm`, `*.json`) | English |
| File names and paths | English |
| Error messages in code | English |

## Change approval process

Every pull request must follow the language conventions above. Reviewers reject
changes where documentation is not in English or code is not in English.
