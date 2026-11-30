<#-- Based on Keycloak 26.8.2's keycloak.v2/login/register.ftl (Apache-2.0). -->
<#import "template.ftl" as layout>
<#import "field.ftl" as field>
<#import "user-profile-commons.ftl" as userProfile>
<#import "register-commons.ftl" as registration>
<#import "password-validation.ftl" as validator>
<#import "auth-mode.ftl" as authMode>

<@layout.registrationLayout displayMessage=messagesPerField.exists('global'); section>
    <#if section == "header">
        ${msg(messageHeader!'registerTitle')}
    <#elseif section == "form">
        <@authMode.navigation active="register" />
        <form id="kc-register-form" class="${properties.kcFormClass!}" action="${url.registrationAction}"
              method="post" novalidate="novalidate">
            <@userProfile.userProfileFormFields; callback, attribute>
                <#if callback == 'afterField' && passwordRequired??
                    && attribute.name == realm.registrationEmailAsUsername?then('email', 'username')>
                    <@field.password name="password" required=true label=msg('password') autocomplete="new-password" />
                    <@field.password name="password-confirm" required=true label=msg('passwordConfirm') autocomplete="new-password" />
                </#if>
            </@userProfile.userProfileFormFields>
            <@registration.termsAcceptance />
            <div id="kc-form-buttons" class="${properties.kcFormButtonsClass!}">
                <button class="${properties.kcButtonClass!} ${properties.kcButtonPrimaryClass!} ${properties.kcButtonBlockClass!} ${properties.kcButtonLargeClass!}"
                        type="submit" id="kc-submit">${msg('fvCreateAccount')}</button>
            </div>
        </form>
        <@validator.templates />
        <@validator.script field="password" />
    </#if>
</@layout.registrationLayout>
