/** Rust. Capture names are the contract with extract/rust.ts. */
export const RUST_QUERY = `
(mod_item) @def.mod
(function_item) @def.function
(function_signature_item) @def.signature
(struct_item) @def.struct
(enum_item) @def.enum
(trait_item) @def.trait
(type_item) @def.type
(const_item) @def.const
(use_declaration) @import
(call_expression) @call
(let_declaration) @local
(if_expression) @branch
(match_expression) @branch
(for_expression) @branch
(while_expression) @branch
(loop_expression) @branch
(binary_expression operator: ["&&" "||"]) @branch
`;
