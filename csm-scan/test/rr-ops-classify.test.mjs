// G2-13 (license classification) and G2-14b (nested Python test layouts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { runScanner, withFixture } from "./harness.mjs";

const deep = (name) => fileURLToPath(new URL(`../lib/scan/deep/${name}.mjs`, import.meta.url));

const LICENSES = {
  BSD: `BSD 3-Clause License

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

3. Neither the name of the copyright holder nor the names of its contributors
   may be used to endorse products without specific prior written permission.
`,
  "BSD (untitled)": `Copyright (c) 2024, X

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met.
Use is limited; no permission is implied.
`,
  "Apache-2.0": `                                 Apache License
                           Version 2.0, January 2004

   "You" (or "Your") shall mean an individual or Legal Entity
   exercising permissions granted by this License. Including but not limited to.
`,
  LGPL: `                   GNU LESSER GENERAL PUBLIC LICENSE
  This version of the GNU Lesser General Public License incorporates
the terms and conditions of version 3 of the GNU General Public License
`,
  GPL: `                    GNU GENERAL PUBLIC LICENSE
                       Version 2, June 1991
  (Some other Free Software Foundation software is covered by
the GNU Lesser General Public License instead.) You have permission; limited.
`,
  MPL: `Mozilla Public License Version 2.0
1.12. "Secondary License" means the GNU General Public License, Version 2.0.
`,
  MIT: `Copyright (c) 2024 X

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software.
`,
  ISC: `Copyright (c) 2024 X

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted. THE SOFTWARE IS PROVIDED
"AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES. Limited.
`,
  "Other (see file)": `Proprietary. No rights granted without written permission.
Liability is limited. See disclaimer.
`,
};

test("G2-13: licences are classified from their identifying phrases", async () => {
  const got = {};
  for (const [name, text] of Object.entries(LICENSES)) {
    await withFixture("rr-ops-lic", { LICENSE: text }, async (dir) => {
      const r = await runScanner(deep("documentation"), dir, { files: ["LICENSE"] });
      got[name] = r.findings.license.name;
    });
  }
  const expected = Object.fromEntries(
    Object.keys(LICENSES).map((k) => [k, k === "BSD (untitled)" ? "BSD" : k]),
  );
  assert.deepEqual(got, expected);
});

test("G2-14b: nested Python test layouts are counted; support trees are not", async () => {
  const counted = [
    "app/tests/test_models.py",
    "src/pkg/test_util.py",
    "test/test_c.py",
    "util_test.py",
    "scripts/tests/test_tool.py",
  ];
  const excluded = [
    "app/tests/fixtures/test_data.py",
    "app/tests/support/test_helper.py",
    "test/fixtures/test_data.py",
    "scripts/smoke_test.py",
    "vendor/site-packages/pkg/test_dep.py",
  ];
  const files = Object.fromEntries(
    [...counted, ...excluded].map((f) => [f, "def test_a():\n    pass\n"]),
  );
  files["pyproject.toml"] = '[project]\nname = "x"\ndependencies = ["pytest"]\n';
  await withFixture("rr-ops-pytest", files, async (dir) => {
    const r = await runScanner(deep("testing"), dir, {
      files: Object.keys(files),
      ecosystems: { all: ["python"] },
    });
    assert.deepEqual(r.findings.sampleFiles, counted.toSorted());
    assert.ok(r.findings.testDirs.includes("app/tests"));
    assert.match(r.findings.countingRule, /\*_test\.py .*at any depth/);
  });
});
