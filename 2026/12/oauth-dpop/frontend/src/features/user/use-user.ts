// これはtanstack queryでユーザー情報を取得するためのカスタムフックです。
// 今回のサンプルでは使用しないですが、実際のアプリケーションではユーザー情報を取得するために使用できます。
import { useQuery } from "@tanstack/react-query";

import { apiGet } from "../../api/client";

type User = {
  id: string;
  name: string;
};

export function useUser() {
  return useQuery({
    queryKey: ["user"],

    queryFn: () => apiGet<User>("/users/me"),
  });
}
