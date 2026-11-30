<#-- Based on Keycloak 26.8.2's keycloak.v2/login/login.ftl (Apache-2.0). -->
<#import "template.ftl" as layout>
<#import "field.ftl" as field>
<#import "buttons.ftl" as buttons>
<#import "social-providers.ftl" as identityProviders>
<#import "passkeys.ftl" as passkeys>
<#import "auth-mode.ftl" as authMode>

<@layout.registrationLayout displayMessage=!messagesPerField.existsError('username','password'); section>
    <#if section == "header">
        ${msg("loginAccountTitle")}
    <#elseif section == "form">
        <#if realm.password && realm.registrationAllowed && !registrationDisabled??
            && ((client.clientId)!"") == properties.fvMemberClientId>
            <@authMode.navigation active="login" />
        </#if>
        <div id="kc-form">
            <div id="kc-form-wrapper">
                <#if realm.password>
                    <form id="kc-form-login" class="${properties.kcFormClass!}" action="${url.loginAction}"
                          method="post" onsubmit="login.disabled = true; return true;" novalidate="novalidate">
                        <#if !usernameHidden??>
                            <#assign label=msg(realm.loginWithEmailAllowed?then('usernameOrEmail', 'username'))>
                            <@field.input name="username" label=label error=messagesPerField.getFirstError('username','password')
                                autofocus=true autocomplete=(enableWebAuthnConditionalUI?has_content)?then('username webauthn', 'username')
                                value=login.username!'' />
                            <@field.password name="password" label=msg('password') error=""
                                forgotPassword=realm.resetPasswordAllowed autocomplete="current-password">
                                <#if realm.rememberMe>
                                    <@field.checkbox name="rememberMe" label=msg('rememberMe') value=login.rememberMe?? />
                                </#if>
                            </@field.password>
                        <#else>
                            <@field.password name="password" label=msg('password') forgotPassword=realm.resetPasswordAllowed
                                autofocus=true autocomplete="current-password" />
                        </#if>
                        <input type="hidden" id="id-hidden-input" name="credentialId"
                            <#if auth.selectedCredential?has_content>value="${auth.selectedCredential}"</#if> />
                        <@buttons.loginButton />
                    </form>
                </#if>
            </div>
        </div>
        <@passkeys.conditionalUIData />
    <#elseif section == "socialProviders">
        <#if ((client.clientId)!"") == properties.fvMemberClientId && realm.password && social.providers?? && social.providers?has_content>
            <@identityProviders.show social=social />
            <p class="fv-existing-account">${msg("fvExistingAccount")}</p>
        </#if>
    </#if>
</@layout.registrationLayout>
