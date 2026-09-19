/** Go. Capture names are the contract with extract/go.ts. */
export const GO_QUERY = `
(function_declaration) @def.function
(method_declaration) @def.method
(type_declaration) @def.typedecl
(const_declaration) @def.constdecl
(var_declaration) @def.vardecl
(import_declaration) @import
(call_expression) @call
(qualified_type) @qtype
(type_identifier) @typeref
(argument_list (identifier) @argref)
(if_statement) @branch
(for_statement) @branch
(expression_case) @branch
(type_case) @branch
(communication_case) @branch
(binary_expression operator: ["&&" "||"]) @branch
`;
