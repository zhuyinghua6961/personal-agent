pluginManagement {
    repositories {
        google {
            content {
                includeGroupByRegex("com\\.android.*")
                includeGroupByRegex("com\\.google.*")
                includeGroupByRegex("androidx.*")
            }
        }
        mavenCentral()
        gradlePluginPortal()
    }
}

dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        mavenCentral()
    }
}

rootProject.name = "PersonalAgent"

include(
    ":app",
    ":core:model",
    ":core:designsystem",
    ":core:storage",
    ":core:auth",
    ":core:network",
    ":core:ui",
    ":feature:auth",
    ":feature:conversations",
    ":feature:composer",
    ":feature:documents",
    ":feature:billing",
    ":feature:sharing",
    ":feature:skills",
    ":feature:tasks",
    ":feature:profile",
    ":feature:chat",
)
