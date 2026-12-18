import { useMutation } from "@tanstack/react-query";
import { useNavigate } from "react-router";

import { signOut } from "~/lib/auth-guard";
import { queryClient } from "~/lib/query";

export function useSignOut() {
  const navigate = useNavigate();

  return useMutation({
    mutationFn: signOut,
    onSuccess: () => {
      queryClient.clear();

      return navigate("/feed", { replace: true });
    },
  });
}
