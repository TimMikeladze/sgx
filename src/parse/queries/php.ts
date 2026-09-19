export const PHP_QUERY = `
(namespace_definition) @def.namespace
(class_declaration) @def.class
(interface_declaration) @def.interface
(trait_declaration) @def.trait
(enum_declaration) @def.enum
(function_definition) @def.function
(method_declaration) @def.method
(namespace_use_declaration) @import
(function_call_expression) @call
(member_call_expression) @call
(scoped_call_expression) @call
(if_statement) @branch
(foreach_statement) @branch
(for_statement) @branch
(while_statement) @branch
(do_statement) @branch
(switch_block) @branch
(catch_clause) @branch
(binary_expression operator: ["&&" "||" "and" "or"]) @branch
`;
