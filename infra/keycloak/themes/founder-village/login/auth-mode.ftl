<#macro navigation active>
    <nav class="fv-auth-mode" aria-label="${msg('fvAuthOptions')}">
        <#if active == "login">
            <span aria-current="page">${msg('loginAccountTitle')}</span>
            <a href="${url.registrationUrl}">${msg('fvSignUp')}</a>
        <#else>
            <a href="${url.loginUrl}">${msg('loginAccountTitle')}</a>
            <span aria-current="page">${msg('fvSignUp')}</span>
        </#if>
    </nav>
</#macro>
