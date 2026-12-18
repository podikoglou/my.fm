import { apiClient, runApi } from "./api";
import { authClient } from "./auth";
import { AUTH_ERROR_PATH } from "./auth-paths";
import { queryClient } from "./query";

export async function signInWithSpotify(callbackURL: string) {
  const { error } = await authClient.signIn.social({
    provider: "spotify",
    callbackURL,
    errorCallbackURL: AUTH_ERROR_PATH,
  });

  if (error) throw new Error(error.message ?? "Spotify sign-in failed.");
}

export async function signOut() {
  const { error } = await authClient.signOut();

  if (error) throw new Error(error.message ?? "Sign-out failed.");
}

export async function requireAuth(callbackURL: string) {
  const session = await authClient.getSession();

  if (!session.data) {
    await signInWithSpotify(callbackURL);

    return { session: null, user: null };
  }

  try {
    const data = await queryClient.fetchQuery({
      queryKey: ["user", "me"],
      queryFn: () => runApi(apiClient.user.me()),
    });

    return { session: session.data, user: data };
  } catch (error) {
    console.error(error);
    await signInWithSpotify(callbackURL);

    return { session: null, user: null };
  }
}
