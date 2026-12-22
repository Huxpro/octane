---
'@octanejs/lynx': patch
---

The Lynx Block core, its delta producer, and the compiled-program transport now describe their interfaces with Lynx's own host-batch and transport types instead of `octane/universal/native`'s. The public `LynxBlockProgram.commit()` resolves to a Lynx host batch, which is still assignable wherever a universal host batch is expected. Runtime behavior is unchanged.
