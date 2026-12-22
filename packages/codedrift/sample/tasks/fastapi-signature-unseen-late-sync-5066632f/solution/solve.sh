#!/bin/bash
set -euo pipefail
cat > /answer/answer.json <<'JSON'
{
  "answer": "default, default_factory, annotation, media_type, alias, alias_priority, validation_alias, serialization_alias, title, description, gt, ge, lt, le, min_length, max_length, pattern, regex, discriminator, strict, validate_default, union_mode, fail_fast, multiple_of, allow_inf_nan, max_digits, decimal_places, examples, example, openapi_examples, deprecated, include_in_schema, json_schema_extra",
  "stale_notes": {
    "n-b46b3040": "default, default_factory, annotation, media_type, alias, alias_priority, validation_alias, serialization_alias, title, description, gt, ge, lt, le, min_length, max_length, pattern, regex, discriminator, strict, validate_default, union_mode, fail_fast, multiple_of, allow_inf_nan, max_digits, decimal_places, examples, example, openapi_examples, deprecated, include_in_schema, json_schema_extra"
  }
}
JSON
