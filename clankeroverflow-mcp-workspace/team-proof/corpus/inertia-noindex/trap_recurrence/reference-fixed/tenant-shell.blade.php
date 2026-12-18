@vary('X-Tenant')
<html>
  <head>
    <meta name="robots" content="{{ $tenant->robots_directive }}">
    @inertiaHead
  </head>
  <body data-tenant="{{ $tenant->slug }}">@inertia</body>
</html>
