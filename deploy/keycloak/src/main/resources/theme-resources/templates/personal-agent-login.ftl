<#import "template.ftl" as layout>
<#import "passkeys.ftl" as passkeys>
<@layout.registrationLayout displayInfo=false; section>
  <#if section = "header">
    登录 Personal Agent
  <#elseif section = "form">
    <#if accountEmailMode!false>
      <form class="${properties.kcFormClass!}" action="${url.loginAction}" method="post">
        <div class="${properties.kcFormGroupClass!}">
          <label for="account-email">邮箱</label>
          <input id="account-email" class="${properties.kcInputClass!}" name="email" type="email" autocomplete="email"
                 value="${accountEmail!}" maxlength="254" required autofocus>
        </div>
        <div class="${properties.kcFormGroupClass!}">
          <label for="account-code">邮箱验证码</label>
          <input id="account-code" class="${properties.kcInputClass!}" name="code" autocomplete="one-time-code"
                 inputmode="numeric" maxlength="6">
        </div>
        <div class="${properties.kcFormGroupClass!}">
          <button class="${properties.kcButtonClass!} ${properties.kcButtonPrimaryClass!}" name="accountAction" value="verify">登录</button>
          <button class="${properties.kcButtonClass!} ${properties.kcButtonDefaultClass!}" id="send-account-code"
                  name="accountAction" value="send" data-retry="${(accountRetryAfter!0)?c}">
            <#if (accountRetryAfter!0) gt 0>重新发送（${accountRetryAfter?c} 秒）<#else>发送验证码</#if>
          </button>
        </div>
        <button class="${properties.kcButtonClass!} ${properties.kcButtonDefaultClass!}"
                name="accountAction" value="password" formnovalidate>使用密码登录</button>
      </form>
      <script src="${url.resourcesPath}/account-code.js" defer></script>
    <#else>
      <form id="kc-form-login" class="${properties.kcFormClass!}" action="${url.loginAction}" method="post">
        <#if !usernameHidden??>
          <div class="${properties.kcFormGroupClass!}">
            <label for="username">用户名或邮箱</label>
            <input id="username" class="${properties.kcInputClass!}" name="username"
                   autocomplete="${(enableWebAuthnConditionalUI?has_content)?then('username webauthn', 'username')}"
                   value="${(login.username)!}" required autofocus>
          </div>
        </#if>
        <div class="${properties.kcFormGroupClass!}">
          <label for="password">密码</label>
          <input id="password" class="${properties.kcInputClass!}" name="password" type="password"
                 autocomplete="current-password" required <#if usernameHidden??>autofocus</#if>>
        </div>
        <#if realm.rememberMe && !usernameHidden??>
          <label><input type="checkbox" name="rememberMe" <#if login.rememberMe??>checked</#if>> 记住我</label>
        </#if>
        <#if messagesPerField.existsError('username','password')>
          <p role="alert">用户名、邮箱或密码有误，请重试。</p>
        </#if>
        <div class="${properties.kcFormGroupClass!}">
          <button id="kc-login" class="${properties.kcButtonClass!} ${properties.kcButtonPrimaryClass!}">登录</button>
          <#if !usernameHidden??>
            <button class="${properties.kcButtonClass!} ${properties.kcButtonDefaultClass!}"
                    name="accountAction" value="email" formnovalidate>使用邮箱验证码登录</button>
          </#if>
        </div>
      </form>
      <@passkeys.conditionalUIData />
    </#if>
    <#if accountUserOrigin?has_content>
      <p><a href="${accountUserOrigin}/register">注册账号</a> · <a href="${accountUserOrigin}/forgot-password">忘记密码</a></p>
    </#if>
  <#elseif section = "socialProviders">
    <#if !(accountEmailMode!false) && social?? && social.providers?has_content>
      <div id="kc-social-providers" class="${properties.kcFormSocialAccountSectionClass!}">
        <h2>${msg("identity-provider-login-label")}</h2>
        <ul class="${properties.kcFormSocialAccountListClass!}">
          <#list social.providers as provider>
            <li><a data-once-link class="${properties.kcFormSocialAccountListButtonClass!}"
                   href="${provider.loginUrl}">${provider.displayName!}</a></li>
          </#list>
        </ul>
      </div>
    </#if>
  </#if>
</@layout.registrationLayout>
