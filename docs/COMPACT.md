# Compact output of read commands

Every read operation (class `read`: core reads and bridge read tools) gives a compact answer by default. The compact answer has the full meaning of the raw answer; only noise is removed. Language: STE.

- Raw answer: input `raw: true` (HTTP and MCP), `--raw` (CLI). The envelope then has `meta.format: "raw"`.
- Compact answer: `meta.format: "compact"`, `data` and, when values repeat, `dict`.
- Not compacted: MCP App tools (tools with `_meta.ui`, for example `figma_audit_design_system`, `ds_dashboard_refresh`) called through the MCP server, because their views parse the raw JSON; write, gate, session operations, `plugin.eval` and `figma_execute` (the script decides its shape), `figma_call` (a write-class dispatcher: call the read tool by its own name).
- Code: `src/compact.ts` (`compact`, `expandCompact`, `normalizeRaw`, `lostValues`). Contract: `OkCompact` in the OpenAPI.

## Rules

| Rule             | Raw                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Compact                                                                                                                                                                                                                                                                                                                                 | Back to raw                                          |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| U (bridge tools) | MCP result `{content: [{type: "text", text: "<JSON as a string>"}], isError, structuredContent, _meta}`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | `{result: <the JSON value>}` (several blocks: `results: [...]` in order), `isError: true` only when true, `_meta` as it is. A text that is not JSON stays a string. Image, audio, resource, resource_link blocks and text blocks with more fields stay as they are. `structuredContent` equal to the single value: `sameAsResult: true` | `rewrapMcp`                                          |
| I                | `"_mcp": "figma-console-mcp"` at the top of each upstream answer (a deeper field with this name stays)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | left out                                                                                                                                                                                                                                                                                                                                | the same text in every answer                        |
| D                | On a Figma node, paint or effect (its string `type` is a node type, a paint type or an effect type: `NODE_TYPES`, `PAINT_TYPES`, `EFFECT_TYPES` in `src/compact.ts`) and on its `props` object (core `nodes.get`): `visible: true`, `locked: false`, `opacity: 1`, `rotation: 0`, `isMask: false`, `minWidth`/`maxWidth`/`minHeight`/`maxHeight: null` (no limit), `boundVariables: {}` (none bound), `blendMode: "PASS_THROUGH"`; on a paint (`SOLID`, `GRADIENT_*`, `IMAGE`, `VIDEO`, `PATTERN`) `blendMode: "NORMAL"` instead. Other objects with a `type` (component properties, `VARIABLE_ALIAS`, styles, change events) keep all values | left out: an absent key means this default (Figma REST API and Plugin API defaults), but only for a key that the operation returns. A key that the operation does not return is unknown, not the default                                                                                                                                | add the default for a key that the operation returns |
| R                | An object or array of 64 or more characters of JSON that occurs 2 or more times                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | written once in `dict` as `"§<n>"`; each occurrence is the string `"§<n>"`. A real string that starts with `§` gets one more `§`                                                                                                                                                                                                        | `expandCompact(data, dict)`                          |

Rule D does not add keys that an operation does not read. In `props`, `nodes.get` reads only `x`, `y`, `width`, `height`, `visible`, `opacity`, `cornerRadius`, `itemSpacing`, `layoutMode`, `characters`. It reads a key only when the node has that property. Thus an absent `visible` or `opacity` in `props` means `true` or `1` only for a node type that has the property; a node type without it (for example `PAGE`) also gives no key, so look at `type`. `props` of `nodes.get` never tells `locked`, `rotation`, `isMask` or the size limits: their values are unknown (read them with `plugin eval`). Rule D does not change `props` of a bridge answer: there `props` holds the instance properties, and a property can be named `visible`. A bridge tool returns the keys of its upstream answer; the raw answer (`raw: true`) shows which keys a tool returns.

Values are not rounded: numbers, ids, names and texts are exact. A `null` stays (for example `nodes: {"1:2": null}` = node not found), and an empty list or object stays.

MCP: a compact bridge result keeps its typed blocks in their order; every other value is a text block with its compact JSON; the dictionary is one more text block `{"dict": {...}}` with only the entries that the text blocks use (a typed block is written in full, so its data is not repeated in the dictionary); `structuredContent` is the full value. A core read always gives `{data, dict?}` (dict only when values repeat) as the text and as `structuredContent`.

## Proof

(a) Field-level check. `compat/scripts/compact-check.ts` takes the raw envelopes of live calls (`compat/scripts/parity-suite.ts --save`, `compat/scripts/compact-capture-core.ts`), builds the compact answer with the code of the daemon (`src/output.ts` resultEnvelope), and compares every leaf (path and value) of `normalizeRaw(raw)` with `expandCompact(compact)`. Any missing, changed or extra leaf is a lost value. Unit tests: `test/compact.test.ts` (counterexamples: `null` of a missing node, strings that look like references, repeated image blocks, 300 random values).

(b) Agent tasks. `test/compact-agent.test.ts`: 5 tasks (find a node by name, a variable value per mode, a text and its style, layout values, bound variables) solved from the raw and from the compact data of live captures give the same answers.

(c) Sizes: see "Measured sizes" below (bytes of `JSON.stringify(data)`, compact = data + dict).

## Measured sizes

Live captures 2026-12-05/06 on the test file "Test file A" and the scratch file (`compat/scripts/compact-check.ts`). Bytes of `JSON.stringify(data)`; compact = data + dict. 133 answers of 99 read commands, lost values: 0. Total: raw 269606 bytes, compact 235692 bytes (87.4 %).

The test files are small: few values repeat, so rule R folds little. Most of the saving comes from rule U (the JSON text in the MCP block is escaped) and rule D. Core reads that already have a compact shape (for example `variables.list`, `nodes.find`) stay at 100 %. Not measured live: `file.reload`, `branch.changes`, `auth.status`.

| Command                                    | Answers | Raw bytes | Compact bytes | Share   | Leaves | Lost |
| ------------------------------------------ | ------- | --------- | ------------- | ------- | ------ | ---- |
| `token_browser_refresh`                    | 1       | 21728     | 19027         | 87.6 %  | 753    | 0    |
| `figma_get_file_versions`                  | 2       | 20271     | 11550         | 57.0 %  | 438    | 0    |
| `ds_dashboard_refresh`                     | 1       | 18441     | 16325         | 88.5 %  | 374    | 0    |
| `variables.list`                           | 2       | 17195     | 17195         | 100.0 % | 787    | 0    |
| `variables.collections`                    | 2       | 9089      | 9089          | 100.0 % | 390    | 0    |
| `figma_export_tokens`                      | 1       | 8759      | 7972          | 91.0 %  | 136    | 0    |
| `components.list`                          | 2       | 8140      | 8140          | 100.0 % | 302    | 0    |
| `figma_cli_resources`                      | 1       | 7955      | 7929          | 99.7 %  | 54     | 0    |
| `nodes.get`                                | 2       | 7917      | 5777          | 73.0 %  | 388    | 0    |
| `figma_generate_changelog`                 | 1       | 7202      | 6919          | 96.1 %  | 68     | 0    |
| `version.list`                             | 2       | 6788      | 5365          | 79.0 %  | 147    | 0    |
| `nodes.find`                               | 2       | 6745      | 6745          | 100.0 % | 402    | 0    |
| `token_browser_export`                     | 1       | 6640      | 6173          | 93.0 %  | 12     | 0    |
| `figma_get_variables`                      | 2       | 5919      | 5019          | 84.8 %  | 220    | 0    |
| `figma_get_file_data`                      | 4       | 5440      | 4277          | 78.6 %  | 222    | 0    |
| `figma_diff_versions`                      | 1       | 5086      | 4847          | 95.3 %  | 64     | 0    |
| `figma_get_changes_since_version`          | 1       | 5038      | 4791          | 95.1 %  | 65     | 0    |
| `figma_audit_design_system_report`         | 1       | 4768      | 4742          | 99.5 %  | 1      | 0    |
| `figma_get_file_at_version`                | 1       | 4526      | 3347          | 74.0 %  | 149    | 0    |
| `figma_check_library_parity`               | 1       | 4183      | 3624          | 86.6 %  | 128    | 0    |
| `figma_cli_read`                           | 1       | 4077      | 3343          | 82.0 %  | 208    | 0    |
| `figma_get_component_for_development`      | 2       | 3560      | 2854          | 80.2 %  | 107    | 0    |
| `figma_generate_component_doc`             | 1       | 3270      | 3074          | 94.0 %  | 19     | 0    |
| `nodes.tree`                               | 2       | 3137      | 3137          | 100.0 % | 164    | 0    |
| `figma_get_text_styles`                    | 1       | 3058      | 2595          | 84.9 %  | 101    | 0    |
| `figma_get_design_system_kit`              | 1       | 2996      | 2858          | 95.4 %  | 17     | 0    |
| `figma_get_file_for_plugin`                | 2       | 2656      | 2182          | 82.2 %  | 101    | 0    |
| `figma_audit_adherence`                    | 1       | 2643      | 2294          | 86.8 %  | 86     | 0    |
| `figma_analyze_component_set`              | 1       | 2635      | 1905          | 72.3 %  | 71     | 0    |
| `figma_capture_screenshot`                 | 1       | 2252      | 2150          | 95.5 %  | 16     | 0    |
| `figma_cli_read.outline`                   | 1       | 2169      | 2143          | 98.8 %  | 1      | 0    |
| `variables.list.collection`                | 2       | 2120      | 2120          | 100.0 % | 100    | 0    |
| `figma_take_screenshot`                    | 1       | 2074      | 1998          | 96.3 %  | 9      | 0    |
| `figma_get_component_for_development_deep` | 1       | 1982      | 1418          | 71.5 %  | 51     | 0    |
| `figma_get_component`                      | 3       | 1968      | 1538          | 78.2 %  | 57     | 0    |
| `figma_navigate`                           | 3       | 1840      | 1585          | 86.1 %  | 21     | 0    |
| `bindings.audit`                           | 2       | 1823      | 1823          | 100.0 % | 75     | 0    |
| `figma_get_status`                         | 1       | 1822      | 1679          | 92.2 %  | 26     | 0    |
| `figma_ds_analyze`                         | 1       | 1815      | 1662          | 91.6 %  | 29     | 0    |
| `figma_search_components`                  | 1       | 1754      | 1485          | 84.7 %  | 59     | 0    |
| `figma_get_console_logs`                   | 1       | 1699      | 1516          | 89.2 %  | 39     | 0    |
| `figma_resolve_components`                 | 1       | 1693      | 1542          | 91.1 %  | 27     | 0    |
| `figma_ds_extract_component`               | 1       | 1667      | 1518          | 91.1 %  | 19     | 0    |
| `figma_ds_verify`                          | 1       | 1662      | 1505          | 90.6 %  | 24     | 0    |
| `figma_audit_component_accessibility`      | 1       | 1577      | 1356          | 86.0 %  | 49     | 0    |
| `figma_lint_design`                        | 1       | 1249      | 1022          | 81.8 %  | 44     | 0    |
| `figma_get_design_changes`                 | 2       | 1168      | 926           | 79.3 %  | 56     | 0    |
| `figma_generate_code_connect`              | 1       | 1110      | 955           | 86.0 %  | 20     | 0    |
| `figma_check_design_parity`                | 1       | 1097      | 920           | 83.9 %  | 27     | 0    |
| `figma_ds_scaffold`                        | 1       | 1088      | 985           | 90.5 %  | 16     | 0    |
| `figma_diagnose`                           | 1       | 1062      | 975           | 91.8 %  | 1      | 0    |
| `figma_list_open_files`                    | 2       | 1026      | 852           | 83.0 %  | 16     | 0    |
| `file.pages`                               | 2       | 919       | 919           | 100.0 % | 42     | 0    |
| `figma_get_design_system_summary`          | 1       | 878       | 729           | 83.0 %  | 31     | 0    |
| `figma_get_library_component_by_key`       | 2       | 844       | 702           | 83.2 %  | 8      | 0    |
| `figma_ds_extract_tokens`                  | 1       | 835       | 732           | 87.7 %  | 14     | 0    |
| `figma_enable_toolsets`                    | 1       | 833       | 724           | 86.9 %  | 22     | 0    |
| `figma_get_component_image`                | 2       | 818       | 648           | 79.2 %  | 14     | 0    |
| `figma_get_library_components`             | 1       | 766       | 663           | 86.6 %  | 13     | 0    |
| `figma_audit_code_adherence`               | 1       | 756       | 645           | 85.3 %  | 23     | 0    |
| `figma_blame_node`                         | 1       | 749       | 634           | 84.6 %  | 16     | 0    |
| `snapshot.save`                            | 2       | 604       | 604           | 100.0 % | 18     | 0    |
| `file.info`                                | 2       | 590       | 590           | 100.0 % | 16     | 0    |
| `figma_audit_design_system`                | 1       | 565       | 539           | 95.4 %  | 1      | 0    |
| `components.get`                           | 2       | 544       | 544           | 100.0 % | 22     | 0    |
| `figma_cli_diff`                           | 1       | 537       | 511           | 95.2 %  | 19     | 0    |
| `figma_cli_changelog`                      | 1       | 537       | 511           | 95.2 %  | 19     | 0    |
| `library.status`                           | 2       | 530       | 530           | 100.0 % | 14     | 0    |
| `figma_ds_setup_storybook`                 | 1       | 524       | 449           | 85.7 %  | 6      | 0    |
| `figma_clear_console`                      | 2       | 521       | 379           | 72.7 %  | 8      | 0    |
| `variables.get`                            | 2       | 500       | 500           | 100.0 % | 34     | 0    |
| `figma_get_component_details`              | 1       | 494       | 391           | 79.1 %  | 10     | 0    |
| `screenshot`                               | 1       | 463       | 463           | 100.0 % | 11     | 0    |
| `figma_reload_plugin`                      | 1       | 453       | 380           | 83.9 %  | 5      | 0    |
| `figma_watch_console`                      | 1       | 450       | 353           | 78.4 %  | 11     | 0    |
| `figma_get_comments`                       | 2       | 446       | 288           | 64.6 %  | 18     | 0    |
| `figma_get_annotation_categories`          | 1       | 421       | 350           | 83.1 %  | 4      | 0    |
| `figma_scan_code_accessibility`            | 1       | 410       | 323           | 78.8 %  | 9      | 0    |
| `figma_get_library_analytics`              | 1       | 398       | 331           | 83.2 %  | 3      | 0    |
| `figma_get_annotations`                    | 1       | 391       | 320           | 81.8 %  | 4      | 0    |
| `figma_get_library_variables`              | 1       | 380       | 313           | 82.4 %  | 3      | 0    |
| `figma_get_styles`                         | 2       | 376       | 230           | 61.2 %  | 10     | 0    |
| `figma_get_slots`                          | 1       | 346       | 279           | 80.6 %  | 3      | 0    |
| `figma_reconnect`                          | 1       | 344       | 261           | 75.9 %  | 6      | 0    |
| `figma_ds_status`                          | 1       | 321       | 244           | 76.0 %  | 4      | 0    |
| `snapshot.save.page`                       | 1       | 302       | 302           | 100.0 % | 9      | 0    |
| `figma_export_assets`                      | 1       | 279       | 216           | 77.4 %  | 2      | 0    |
| `figma_get_code_connect_map`               | 1       | 275       | 208           | 75.6 %  | 3      | 0    |
| `figma_audit_code_connect`                 | 1       | 275       | 208           | 75.6 %  | 3      | 0    |
| `figma_get_selection`                      | 1       | 254       | 169           | 66.5 %  | 8      | 0    |
| `figma_get_token_values`                   | 1       | 246       | 167           | 67.9 %  | 6      | 0    |
| `figma_find_usages`                        | 1       | 245       | 182           | 74.3 %  | 2      | 0    |
| `figma_get_animations`                     | 1       | 245       | 182           | 74.3 %  | 2      | 0    |
| `figma_list_shaders`                       | 1       | 245       | 182           | 74.3 %  | 2      | 0    |
| `figma_get_code_layers`                    | 1       | 245       | 182           | 74.3 %  | 2      | 0    |
| `file.open`                                | 1       | 241       | 241           | 100.0 % | 6      | 0    |
| `figma_browse_tokens`                      | 1       | 230       | 204           | 88.7 %  | 1      | 0    |
| `branch.list`                              | 2       | 230       | 230           | 100.0 % | 7      | 0    |
| `components`                               | 1       | 172       | 172           | 100.0 % | 6      | 0    |
