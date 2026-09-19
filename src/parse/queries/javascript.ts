/**
 * JavaScript (and JSX). Capture names are the contract with extract/ecma.ts:
 * def.* declarations, import/export statements, call/new/argref/jsx references,
 * assign (CommonJS exports), branch (complexity).
 */
export const JAVASCRIPT_CORE = `
(function_declaration) @def.function
(generator_function_declaration) @def.function
(class_declaration) @def.class
(method_definition) @def.method
(field_definition) @def.field
(lexical_declaration (variable_declarator) @def.var)
(variable_declaration (variable_declarator) @def.var)
(import_statement) @import
(export_statement) @export
(call_expression) @call
(new_expression) @new
(arguments (identifier) @argref)
(expression_statement (assignment_expression) @assign)
(if_statement) @branch
(for_statement) @branch
(for_in_statement) @branch
(while_statement) @branch
(do_statement) @branch
(switch_case) @branch
(catch_clause) @branch
(ternary_expression) @branch
(binary_expression operator: ["&&" "||" "??"]) @branch
`;

export const JSX_PATTERNS = `
(jsx_opening_element name: (_) @jsx)
(jsx_self_closing_element name: (_) @jsx)
`;

export const JAVASCRIPT_QUERY = JAVASCRIPT_CORE + JSX_PATTERNS;
