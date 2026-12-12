# Why use a native provider

A clean Harness installation needs a local default, a live model list, and a way to keep each session on the model it selected. The [decision log](decisions.tsv) links each experiment to its evidence.

| Design considered | What the tests showed | Decision |
| --- | --- | --- |
| Static OpenAI-compatible provider | Stock Harness can call LM Studio with a supplied catalog, endpoint, and placeholder credential. | Keep it as a comparison client. |
| Discover every OpenAI-compatible ID | A draft ID returned a different model in [the direct probe](results/lm-studio.json). | Use native chat records and their instance IDs. |
| Native Harness adapter | Harness supplies the picker, session history, permissions, and tools. Its stock ACP output buffers text. | Use the native adapter and forward live deltas through the ACP transport setting. |

## Principles behind the choices

| Principle | Choice |
| --- | --- |
| Foundational Thinking | Check both the selected model and LM Studio's execution record. |
| Attack the Premise | Test whether every advertised ID can identify a chat model. |
| Exhaust the Design Space | Compare automatic discovery with the manually configured pi-ai control. |
| Experience First | Open the actual web picker and check the first token before releasing the rest of the response. |
| Model the Domain | Store the catalog by exact ID. Bind a request to one route for its lifetime. |
| Boundary Discipline | Keep credentials, transport, message conversion, and Harness hooks separate. |
| Separate Before Serializing Shared State | Give each client its own writable profile. Serialize real inference against one server. |
| Make Operations Idempotent | Install twice and verify that a retried completion does not execute the same tool again. |
| Fix Root Causes | Set the local compaction budget before Harness loads each web preset. |
| Build the Lever | Ship the same scripts used to run the comparison. |
| Test Behavior, Not Implementation | Match file contents and tool IDs in the actual next request. |
| Prove It Works | Install the packed archive in a fresh profile with external network access denied. |
| Sequence Work into Verifiable Units | Capture controls first, then check the protocol, the installed plugin, and the repeated comparison. |
| Explain the Number | Keep the raw observations and distinguish client text chunks from model tokens. |
| Encode Lessons in Structure | Turn interrupted tool calls, cancelled discovery, and route collisions into regression tests. |
