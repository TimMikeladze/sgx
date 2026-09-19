/** Python. Capture names are the contract with extract/python.ts. */
export const PYTHON_QUERY = `
(function_definition) @def.function
(class_definition) @def.class
(module (expression_statement (assignment left: (identifier)) @def.var))
(import_statement) @import
(import_from_statement) @import
(call) @call
(argument_list (identifier) @argref)
(keyword_argument value: (identifier) @argref)
(default_parameter value: (identifier) @argref)
(decorator (identifier) @argref)
(type (identifier) @typeref)
(type (generic_type (identifier) @typeref))
(if_statement) @branch
(elif_clause) @branch
(for_statement) @branch
(while_statement) @branch
(except_clause) @branch
(conditional_expression) @branch
(boolean_operator) @branch
(for_in_clause) @branch
(case_clause) @branch
`;
