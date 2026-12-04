ALTER TABLE builtin_tool_tests
    DROP CONSTRAINT builtin_tool_tests_capability_check,
    ADD CONSTRAINT builtin_tool_tests_capability_check
        CHECK (capability IN ('ocr', 'search', 'fetch', 'asr'));
