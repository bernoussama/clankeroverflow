@cache('tenant-shell')
<html>
  <head>
    @inertiaHead
  </head>
  <body data-tenant="{{ $tenant->slug }}">@inertia</body>
</html>
