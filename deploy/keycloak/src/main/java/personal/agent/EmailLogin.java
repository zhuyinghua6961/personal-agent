package personal.agent;

import jakarta.ws.rs.core.MultivaluedMap;
import jakarta.ws.rs.core.Response;
import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.time.Instant;
import java.util.Map;
import org.keycloak.authentication.AuthenticationFlowContext;
import org.keycloak.authentication.authenticators.browser.UsernamePasswordForm;
import org.keycloak.forms.login.LoginFormsProvider;
import org.keycloak.models.KeycloakSession;
import org.keycloak.models.UserModel;
import org.keycloak.util.JsonSerialization;

final class EmailLogin extends UsernamePasswordForm {
    private static final String OTP_VIEW = "personal-agent-email-view";
    private static final String EMAIL = "personal-agent-email";
    private static final String SEND_AFTER = "personal-agent-send-after";
    private static final HttpClient HTTP = HttpClient.newBuilder()
        .connectTimeout(Duration.ofSeconds(3)).followRedirects(HttpClient.Redirect.NEVER).build();

    EmailLogin(KeycloakSession session) {
        super(session);
    }

    @Override
    public void action(AuthenticationFlowContext context) {
        var session = context.getAuthenticationSession();
        var data = context.getHttpRequest().getDecodedFormParameters();
        String action = data.getFirst("accountAction");
        if ("password".equals(action)) {
            session.removeAuthNote(OTP_VIEW);
            authenticate(context);
            return;
        }
        if ("email".equals(action) && context.getUser() == null) {
            session.setAuthNote(OTP_VIEW, "true");
            context.challenge(challenge(context, data));
            return;
        }
        if (session.getAuthNote(OTP_VIEW) != null && ("send".equals(action) || "verify".equals(action))) {
            verifyEmail(context, action, data.getFirst("email"), data.getFirst("code"));
            return;
        }
        super.action(context);
    }

    private void verifyEmail(AuthenticationFlowContext context, String action, String email, String code) {
        if (email == null || email.length() > 254 || !email.matches("[^\\s@]+@[^\\s@]+\\.[^\\s@]+")) {
            context.challenge(form(context, "请输入有效的邮箱地址", null));
            return;
        }
        var session = context.getAuthenticationSession();
        session.setAuthNote(EMAIL, email);
        try {
            if ("send".equals(action)) {
                if (remaining(context) > 0) {
                    context.challenge(form(context, "操作过于频繁，请稍后重试", null));
                    return;
                }
                var result = call(context, "code", Map.of("email", email));
                if (result.statusCode() == 202 || result.statusCode() == 429) {
                    session.setAuthNote(SEND_AFTER, Long.toString(Instant.now().getEpochSecond() + 60));
                }
                context.challenge(switch (result.statusCode()) {
                    case 202 -> form(context, null, "若邮箱可用于登录，验证码将发送到该邮箱。");
                    case 429 -> form(context, "操作过于频繁，请稍后重试", null);
                    case 400 -> form(context, "请输入有效的邮箱地址", null);
                    default -> form(context, "发送失败，请稍后重试", null);
                });
                return;
            }
            if (code == null || !code.matches("[0-9]{6}")) {
                context.challenge(form(context, "验证码错误或已过期", null));
                return;
            }
            var result = call(context, "confirm", Map.of("email", email, "code", code));
            if (result.statusCode() == 200) {
                var response = JsonSerialization.readValue(result.body(), Map.class);
                if (response.get("subject") instanceof String id) {
                    UserModel user = context.getSession().users().getUserById(context.getRealm(), id);
                    if (user != null && user.isEnabled() && user.isEmailVerified() &&
                            email.equalsIgnoreCase(user.getEmail()) && enabledUser(context, user) &&
                            (context.getUser() == null || context.getUser().getId().equals(id))) {
                        context.setUser(user);
                        context.success();
                        return;
                    }
                }
            }
            context.challenge(form(context, result.statusCode() == 429 ? "操作过于频繁，请稍后重试" :
                result.statusCode() >= 500 ? "暂时无法登录，请稍后重试" : "验证码错误或已过期", null));
        } catch (IOException | IllegalArgumentException | IllegalStateException error) {
            context.challenge(form(context, "暂时无法完成操作，请稍后重试", null));
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            context.challenge(form(context, "暂时无法完成操作，请稍后重试", null));
        }
    }

    private HttpResponse<byte[]> call(AuthenticationFlowContext context, String action, Map<String, String> body)
            throws IOException, InterruptedException {
        String origin = setting("PERSONAL_AGENT_ACCOUNT_API");
        URI url = URI.create(origin.replaceFirst("/+$", "") + "/internal/v1/account/login/" + action);
        if (!"https".equals(url.getScheme()) &&
                !("http".equals(url.getScheme()) && "127.0.0.1".equals(url.getHost()))) {
            throw new IllegalStateException();
        }
        var request = HttpRequest.newBuilder(url)
            .header("Authorization", "Bearer " + setting("PERSONAL_AGENT_ACCOUNT_BRIDGE_TOKEN"))
            .header("Content-Type", "application/json")
            .header("X-Account-Client-IP", context.getConnection().getRemoteAddr())
            .timeout(Duration.ofSeconds(15))
            .POST(HttpRequest.BodyPublishers.ofByteArray(JsonSerialization.writeValueAsBytes(body)))
            .build();
        return HTTP.send(request, HttpResponse.BodyHandlers.ofByteArray());
    }

    private static String setting(String name) {
        String value = System.getenv(name);
        if (value == null || value.isBlank()) throw new IllegalStateException();
        return value;
    }

    private long remaining(AuthenticationFlowContext context) {
        String value = context.getAuthenticationSession().getAuthNote(SEND_AFTER);
        return value == null ? 0 : Math.max(0, Long.parseLong(value) - Instant.now().getEpochSecond());
    }

    private Response form(AuthenticationFlowContext context, String error, String notice) {
        LoginFormsProvider form = context.form();
        if (error != null) form.setError(error);
        if (notice != null) form.setSuccess(notice);
        return createLoginForm(form.setAttribute("accountEmailMode", true)
            .setAttribute("accountEmail", context.getAuthenticationSession().getAuthNote(EMAIL))
            .setAttribute("accountRetryAfter", remaining(context)));
    }

    @Override
    protected Response challenge(AuthenticationFlowContext context, MultivaluedMap<String, String> data) {
        if (context.getAuthenticationSession().getAuthNote(OTP_VIEW) != null) return form(context, null, null);
        LoginFormsProvider form = context.form();
        if (!data.isEmpty()) form.setFormData(data);
        return createLoginForm(form);
    }

    @Override
    protected Response createLoginForm(LoginFormsProvider form) {
        String userOrigin = System.getenv("PERSONAL_AGENT_USER_ORIGIN");
        return form.setAttribute("accountUserOrigin", userOrigin == null ? "" : userOrigin.replaceFirst("/+$", ""))
            .createForm("personal-agent-login.ftl");
    }
}
