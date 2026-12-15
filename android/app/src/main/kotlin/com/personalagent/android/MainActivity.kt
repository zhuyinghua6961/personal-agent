package com.personalagent.android

import android.graphics.Color
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.hilt.navigation.compose.hiltViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.compose.rememberNavController
import com.personalagent.core.designsystem.components.PaSnackbarHost
import com.personalagent.core.designsystem.theme.PaTheme
import com.personalagent.core.designsystem.theme.PersonalAgentTheme
import com.personalagent.core.designsystem.theme.resolveDarkTheme
import com.personalagent.core.model.SelfServicePurpose
import com.personalagent.core.model.SessionState
import com.personalagent.feature.auth.AccountSelfServiceScreen
import com.personalagent.feature.auth.LoginScreen
import dagger.hilt.android.AndroidEntryPoint

private object AppRoutes {
    const val LOGIN = "login"
    const val REGISTER = "register"
    const val FORGOT_PASSWORD = "forgot-password"
    const val CHANGE_PASSWORD = "change-password"
    const val WORKSPACE = "workspace"
}

@AndroidEntryPoint
class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        setContent {
            val viewModel: MainViewModel = hiltViewModel()
            val themePreference by viewModel.themePreference.collectAsStateWithLifecycle()
            val isDark = resolveDarkTheme(themePreference)

            LaunchedEffect(isDark) {
                val barStyle = if (isDark) {
                    SystemBarStyle.dark(Color.TRANSPARENT)
                } else {
                    SystemBarStyle.light(Color.TRANSPARENT, Color.TRANSPARENT)
                }
                enableEdgeToEdge(statusBarStyle = barStyle, navigationBarStyle = barStyle)
            }

            PersonalAgentTheme(themePreference = themePreference) {
                PersonalAgentApp(viewModel = viewModel)
            }
        }
    }
}

@Composable
private fun PersonalAgentApp(viewModel: MainViewModel) {
    val sessionState by viewModel.sessionState.collectAsStateWithLifecycle()
    val themePreference by viewModel.themePreference.collectAsStateWithLifecycle()
    val signingOut by viewModel.signingOut.collectAsStateWithLifecycle()
    val snackbarHostState = remember { SnackbarHostState() }
    val context = LocalContext.current

    LaunchedEffect(Unit) {
        viewModel.snackbarMessages.collect { message ->
            snackbarHostState.showSnackbar(message)
        }
    }

    Scaffold(
        containerColor = PaTheme.colors.canvas,
        contentWindowInsets = WindowInsets(0, 0, 0, 0),
        snackbarHost = {
            PaSnackbarHost(
                hostState = snackbarHostState,
                modifier = Modifier
                    .navigationBarsPadding()
                    .imePadding(),
            )
        },
    ) { innerPadding ->
        Box(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding),
        ) {
            when (val current = sessionState) {
                SessionState.Loading -> {
                    Surface(
                        modifier = Modifier.fillMaxSize(),
                        color = PaTheme.colors.canvas,
                    ) {
                        Box(contentAlignment = Alignment.Center) {
                            CircularProgressIndicator(color = PaTheme.colors.ink)
                        }
                    }
                }

                is SessionState.Unauthenticated -> {
                    val authNav = rememberNavController()
                    NavHost(
                        navController = authNav,
                        startDestination = AppRoutes.LOGIN,
                    ) {
                        composable(AppRoutes.LOGIN) {
                            LoginScreen(
                                themePreference = themePreference,
                                onSelectTheme = viewModel::selectTheme,
                                sessionNotice = current.notice,
                                sessionError = current.error,
                                onNavigateRegister = { authNav.navigate(AppRoutes.REGISTER) },
                                onNavigateForgotPassword = { authNav.navigate(AppRoutes.FORGOT_PASSWORD) },
                                onOpenAdminInBrowser = { url -> CustomTabsLauncher.openUrl(context, url) },
                            )
                        }
                        composable(AppRoutes.REGISTER) {
                            AccountSelfServiceScreen(
                                purpose = SelfServicePurpose.REGISTER,
                                onBack = { authNav.popBackStack() },
                                onFinished = { message ->
                                    viewModel.showNoticeOnLogin(message)
                                    authNav.popBackStack(AppRoutes.LOGIN, inclusive = false)
                                },
                            )
                        }
                        composable(AppRoutes.FORGOT_PASSWORD) {
                            AccountSelfServiceScreen(
                                purpose = SelfServicePurpose.RESET,
                                onBack = { authNav.popBackStack() },
                                onFinished = { message ->
                                    viewModel.showNoticeOnLogin(message)
                                    authNav.popBackStack(AppRoutes.LOGIN, inclusive = false)
                                },
                            )
                        }
                    }
                }

                is SessionState.Authenticated -> {
                    val workspaceNav = rememberNavController()
                    NavHost(
                        navController = workspaceNav,
                        startDestination = AppRoutes.WORKSPACE,
                    ) {
                        composable(AppRoutes.WORKSPACE) {
                            WorkspaceShellPlaceholder(
                                accountId = current.accountId,
                                serverOrigin = viewModel.appConfig.normalizedOrigin,
                                selfServiceEnabled = viewModel.appConfig.selfServiceEnabled,
                                themePreference = themePreference,
                                signingOut = signingOut,
                                onSelectTheme = viewModel::selectTheme,
                                onChangePassword = { workspaceNav.navigate(AppRoutes.CHANGE_PASSWORD) },
                                onSignOut = viewModel::signOut,
                            )
                        }
                        composable(AppRoutes.CHANGE_PASSWORD) {
                            AccountSelfServiceScreen(
                                purpose = SelfServicePurpose.CHANGE,
                                onBack = { workspaceNav.popBackStack() },
                                onFinished = { /* SessionManager already transitioned to Unauthenticated with notice */ },
                            )
                        }
                    }
                }
            }
        }
    }
}
