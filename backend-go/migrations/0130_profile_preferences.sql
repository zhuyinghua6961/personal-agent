ALTER TABLE account_profiles
    ADD COLUMN form_of_address text NOT NULL DEFAULT '' CHECK (length(form_of_address) <= 40),
    ADD COLUMN response_style text NOT NULL DEFAULT 'default'
        CHECK (response_style IN ('default', 'concise', 'professional', 'detailed', 'casual')),
    ADD COLUMN reply_language text NOT NULL DEFAULT 'follow'
        CHECK (reply_language IN ('follow', 'zh-CN', 'en'));

ALTER TABLE conversation_turns ADD COLUMN profile_preferences jsonb;
