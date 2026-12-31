// stacks-reviewed-default: 2005a6fe548e9d36
import { Action } from '@stacksjs/actions/runtime'
import { optionalRequestUser } from '@stacksjs/auth'
import logout from '@stacksjs/defaults/app/Actions/Auth/LogoutAction'
import { clearImpersonationCookie, endSupportView, hasImpersonationCredential } from '../Account/impersonation'
import { forgetSignedOutDevice } from '../Account/sign-out-device'

/**
 * Sign out, and forget what this device was signed up for as this person.
 *
 * The phone names its device-scoped registrations in the request (its courier
 * offer device), and they are revoked before the session ends, while the
 * request still says whose they are. See app/Actions/Account/sign-out-device.ts.
 */
export default new Action({
  name: 'LogoutAction',
  description: 'Logout from the application, revoking this device\'s alerts.',
  method: 'POST',
  async handle(request) {
    const hadImpersonation = hasImpersonationCredential(request)
    if (hadImpersonation)
      await endSupportView(request as unknown as Pick<Request, 'headers'>)
    const user = await optionalRequestUser(request).catch(() => null)
    if (user?.id)
      await forgetSignedOutDevice(Number(user.id), request)
    const res = await logout.handle(request)
    if (hadImpersonation && res instanceof Response) {
      const headers = new Headers(res.headers)
      headers.append('Set-Cookie', clearImpersonationCookie())
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
    }
    return res
  },
})
