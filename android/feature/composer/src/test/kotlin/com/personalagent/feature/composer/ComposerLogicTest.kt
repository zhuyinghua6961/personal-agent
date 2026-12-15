package com.personalagent.feature.composer

import com.personalagent.core.model.ChatModel
import com.personalagent.core.model.ModelThinkingSpec
import com.personalagent.core.model.Skill
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ComposerLogicTest {
    private val skills = listOf(
        Skill(id = "generate-file", name = "文件生成", description = "导出文档", inputHint = "输入需求"),
        Skill(id = "table-clean", name = "表格清洗", description = "处理 Excel", inputHint = "上传表格"),
        Skill(id = "table-clean-v2", name = "表格清洗", description = "新版处理", inputHint = "上传表格"),
    )

    @Test
    fun slashTriggersAndSkillSelectionResolveCollisions() {
        assertTrue(shouldOpenSlashSkillPicker("/", skills).first)
        assertTrue(shouldOpenSlashSkillPicker("/ski", skills).first)
        assertTrue(shouldOpenSlashSkillPicker("/skills ", skills).first)
        assertFalse(shouldOpenSlashSkillPicker("/skills 文件生成 帮我写周报", skills).first)

        // Unique name uses display name
        assertEquals(
            "/skills 文件生成 ",
            applySkillSelection("/sk", skills[0], skills),
        )
        // Colliding name falls back to skill id
        assertEquals(
            "/skills table-clean 核对数据",
            applySkillSelection("核对数据", skills[1], skills),
        )
    }

    @Test
    fun thinkingEffortFiltersNoneWhenEnabledAndClearsWhenDisabled() {
        val model = ChatModel(
            id = "m1",
            name = "Reasoner",
            providerName = "OpenAI",
            thinking = ModelThinkingSpec(
                modes = listOf("enabled", "disabled"),
                efforts = listOf("none", "low", "medium", "high"),
            ),
        )
        assertEquals(listOf("low", "medium", "high"), resolveAvailableEfforts(model, "enabled"))
        assertEquals(emptyList<String>(), resolveAvailableEfforts(model, "disabled"))
        assertEquals(listOf("none", "low", "medium", "high"), resolveAvailableEfforts(model, "default"))
        assertEquals("", resolveThinkingEffort(model, "enabled", "none"))
        assertEquals("high", resolveThinkingEffort(model, "enabled", "high"))
    }
}
