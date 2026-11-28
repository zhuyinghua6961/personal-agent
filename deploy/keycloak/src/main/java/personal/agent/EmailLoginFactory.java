package personal.agent;

import java.util.List;
import org.keycloak.Config;
import org.keycloak.authentication.Authenticator;
import org.keycloak.authentication.AuthenticatorFactory;
import org.keycloak.models.AuthenticationExecutionModel.Requirement;
import org.keycloak.models.KeycloakSession;
import org.keycloak.models.KeycloakSessionFactory;
import org.keycloak.provider.ProviderConfigProperty;

public final class EmailLoginFactory implements AuthenticatorFactory {
    @Override public String getId() { return "personal-agent-email-login"; }
    @Override public String getDisplayType() { return "Personal Agent Password or Email Code"; }
    @Override public String getReferenceCategory() { return "password"; }
    @Override public String getHelpText() { return "Uses realm passwords or verifies a code through Personal Agent."; }
    @Override public Authenticator create(KeycloakSession session) { return new EmailLogin(session); }
    @Override public Requirement[] getRequirementChoices() { return new Requirement[]{Requirement.REQUIRED, Requirement.DISABLED}; }
    @Override public boolean isConfigurable() { return false; }
    @Override public boolean isUserSetupAllowed() { return false; }
    @Override public List<ProviderConfigProperty> getConfigProperties() { return List.of(); }
    @Override public void init(Config.Scope config) {}
    @Override public void postInit(KeycloakSessionFactory factory) {}
    @Override public void close() {}
}
