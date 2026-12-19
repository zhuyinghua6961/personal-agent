package com.personalagent.android

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.viewModels
import androidx.core.content.ContextCompat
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
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.ProcessLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.compose.currentBackStackEntryAsState
import androidx.navigation.compose.rememberNavController
import com.personalagent.android.update.AppUpdateManager
import com.personalagent.core.designsystem.components.PaSnackbarHost
import com.personalagent.core.designsystem.theme.PaTheme
import com.personalagent.core.designsystem.theme.PersonalAgentTheme
import com.personalagent.core.designsystem.theme.resolveDarkTheme
import com.personalagent.core.model.SelfServicePurpose
import com.personalagent.core.model.SessionState
import com.personalagent.feature.auth.AccountSelfServiceScreen
import com.personalagent.feature.auth.LoginScreen
import com.personalagent.feature.chat.ChatWorkspaceScreen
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
    private val mainViewModel: MainViewModel by viewModels()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        mainViewModel.handleIncomingIntent(intent)
        setContent {
            val viewModel = mainViewModel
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

            ObserveProcessAndNetwork(
                onForegroundChanged = viewModel::onForegroundChanged,
                onNetworkChanged = viewModel::onNetworkChanged,
            )

            PersonalAgentTheme(themePreference = themePreference) {
                PersonalAgentApp(viewModel = viewModel)
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        mainViewModel.handleIncomingIntent(intent)
    }

    override fun onResume() {
        super.onResume()
        mainViewModel.onActivityResumed()
    }
}

@Composable
private fun ObserveProcessAndNetwork(
    onForegroundChanged: (Boolean) -> Unit,
    onNetworkChanged: (Boolean) -> Unit,
) {
    val context = LocalContext.current.applicationContext

    DisposableEffect(Unit) {
        val lifecycle = ProcessLifecycleOwner.get().lifecycle
        val observer = object : DefaultLifecycleObserver {
            override fun onStart(owner: LifecycleOwner) {
                onForegroundChanged(true)
            }

            override fun onStop(owner: LifecycleOwner) {
                onForegroundChanged(false)
            }
        }
        lifecycle.addObserver(observer)
        onDispose { lifecycle.removeObserver(observer) }
    }

    DisposableEffect(context) {
        val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
        if (cm == null) {
            onDispose { }
        } else {
            fun queryOnline(): Boolean {
                val network = cm.activeNetwork ?: return false
                val caps = cm.getNetworkCapabilities(network) ?: return false
                return caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
            }
            onNetworkChanged(queryOnline())
            val callback = object : ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: Network) {
                    onNetworkChanged(true)
                }

                override fun onCapabilitiesChanged(network: Network, networkCapabilities: NetworkCapabilities) {
                    onNetworkChanged(networkCapabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET))
                }

                override fun onLost(network: Network) {
                    onNetworkChanged(queryOnline())
                }
            }
            val registered = runCatching { cm.registerDefaultNetworkCallback(callback) }.isSuccess
            onDispose {
                if (registered) {
                    runCatching { cm.unregisterNetworkCallback(callback) }
                }
            }
        }
    }
}

@Composable
private fun PersonalAgentApp(viewModel: MainViewModel) {
    val sessionState by viewModel.sessionState.collectAsStateWithLifecycle()
    val themePreference by viewModel.themePreference.collectAsStateWithLifecycle()
    val signingOut by viewModel.signingOut.collectAsStateWithLifecycle()
    val pendingDeepLink by viewModel.pendingDeepLink.collectAsStateWithLifecycle()
    val updateState by viewModel.updateState.collectAsStateWithLifecycle()
    val checkingUpdate by viewModel.checkingUpdate.collectAsStateWithLifecycle()
    val snackbarHostState = remember { SnackbarHostState() }
    val context = LocalContext.current
    var askedNotificationPermission by rememberSaveable { mutableStateOf(false) }
    val notificationPermissionLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.RequestPermission(),
    ) {
        viewModel.startOrResumeAppUpdate()
    }

    fun startUpdateWithNotificationCheck() {
        if (!askedNotificationPermission &&
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            askedNotificationPermission = true
            notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
        } else {
            viewModel.startOrResumeAppUpdate()
        }
    }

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
                    val backStackEntry by workspaceNav.currentBackStackEntryAsState()
                    val isWorkspaceTopRoute = backStackEntry?.destination?.route == null ||
                        backStackEntry?.destination?.route == AppRoutes.WORKSPACE
                    NavHost(
                        navController = workspaceNav,
                        startDestination = AppRoutes.WORKSPACE,
                    ) {
                        composable(AppRoutes.WORKSPACE) {
                            ChatWorkspaceScreen(
                                accountId = current.accountId,
                                selfServiceEnabled = viewModel.appConfig.selfServiceEnabled,
                                themePreference = themePreference,
                                currentVersionName = viewModel.appConfig.versionName,
                                currentVersionCode = viewModel.appConfig.versionCode,
                                changelogReleases = viewModel.changelogReleases,
                                checkingUpdate = checkingUpdate,
                                updateStatusLabel = AppUpdateManager.formatSettingsStatus(updateState),
                                signingOut = signingOut,
                                isTopRoute = isWorkspaceTopRoute,
                                onSelectTheme = viewModel::selectTheme,
                                onChangePassword = { workspaceNav.navigate(AppRoutes.CHANGE_PASSWORD) },
                                onCheckUpdate = viewModel::checkForAppUpdateManually,
                                onSignOut = viewModel::signOut,
                                onOpenExternalUrl = { url -> CustomTabsLauncher.openUrl(context, url) },
                                onShowSnackbar = viewModel::showSnackbar,
                                pendingDeepLink = pendingDeepLink,
                                onConsumeDeepLink = viewModel::consumeDeepLink,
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
    if (sessionState != SessionState.Loading) {
        updateState?.takeIf { it.dialogVisible }?.let { state ->
            AppUpdateDialog(
                state = state,
                onDismiss = viewModel::dismissAppUpdate,
                onStartOrResume = ::startUpdateWithNotificationCheck,
                onPause = viewModel::pauseAppUpdate,
                onCancel = viewModel::cancelAppUpdate,
                onRunInBackground = viewModel::runAppUpdateInBackground,
                onInstall = viewModel::installAppUpdate,
                onOpenPermissionSettings = viewModel::openInstallPermissionSettings,
                onDownloadInBrowser = {
                    CustomTabsLauncher.openUrl(context, viewModel.browserDownloadUrl())
                },
            )
        }
    }
}
