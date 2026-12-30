import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { MoreHorizontal, Search, UserPlus } from 'lucide-react';
import { type FormEvent, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { createUserRequestSchema, type AdminUser, type Role } from '@hpc-mail/shared';
import { ApiError } from '@/api/errors';
import { queryKeys } from '@/api/query-keys';
import { adminApi } from '@/api/resources';
import { PageHeader } from '@/components/page-header';
import { QueryErrorState } from '@/components/query-error-state';
import { Avatar } from '@/components/ui/avatar';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { CardList, CardListItem } from '@/components/ui/card-list';
import { Input } from '@/components/ui/input';
import { FormField } from '@/components/ui/form-field';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { CopyButton } from '@/components/ui/copy-button';
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader } from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { IconButton } from '@/components/ui/icon-button';
import { Skeleton } from '@/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { toast } from '@/components/ui/toast';
import { formatDateTime, formatRelativeTime } from '@/lib/format';
import { useIsMobile } from '@/lib/use-media-query';
import { useCurrentUser } from '@/lib/use-session';
import { MailboxPolicyDialog } from './mailbox-policy-dialog';

function generatePassword(length = 14): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  const values = new Uint32Array(length);
  crypto.getRandomValues(values);
  let result = '';
  for (const value of values) result += chars[value % chars.length];
  return result;
}

export function ResetPasswordDialog({ target, onClose }: { target: AdminUser | null; onClose: () => void }) {
  const queryClient = useQueryClient();
  const [password, setPassword] = useState('');

  useEffect(() => {
    setPassword(target ? generatePassword() : '');
  }, [target?.id]);

  const mutation = useMutation({
    mutationFn: (id: number) => adminApi.updateUser(id, { password }),
    onSuccess: () => {
      toast({ title: '密码已重置', variant: 'success' });
      void queryClient.invalidateQueries({ queryKey: queryKeys.admin.users });
    },
    meta: { errorTitle: '重置失败' },
  });

  return (
    <Dialog open={target !== null} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader title="重置密码" description={target ? `为用户 ${target.username} 生成临时密码` : undefined} />
        <DialogBody className="flex flex-col gap-3">
          <p className="text-sm text-ink-secondary">下方为临时密码，请复制并转交用户。确认后原密码立即失效。</p>
          <div className="flex items-center gap-2 rounded-md border border-line bg-canvas px-3 py-2">
            <code className="min-w-0 flex-1 break-all font-mono text-sm text-ink">{password}</code>
            <CopyButton value={password} size="sm" />
          </div>
        </DialogBody>
        <DialogFooter>
          <Button variant="secondary" onClick={onClose}>
            取消
          </Button>
          <Button
            loading={mutation.isPending}
            onClick={() => target && mutation.mutate(target.id, { onSuccess: onClose })}
          >
            确认重置
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function CreateUserDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const queryClient = useQueryClient();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState<Role>('user');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setUsername('');
    setPassword(generatePassword());
    setRole('user');
    setError(null);
  }, [open]);

  const create = useMutation({
    mutationFn: () => adminApi.createUser({ username: username.trim(), password, role }),
    onSuccess: (created) => {
      toast({ title: `用户 ${created.username} 已创建`, variant: 'success' });
      void queryClient.invalidateQueries({ queryKey: queryKeys.admin.users });
      onOpenChange(false);
    },
    onError: (err) => setError(err instanceof ApiError ? err.message : '创建失败，请重试'),
  });

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    const parsed = createUserRequestSchema.safeParse({ username: username.trim(), password, role });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? '请检查输入');
      return;
    }
    create.mutate();
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader title="创建用户" description="为用户创建平台账户，并安全交付临时密码。" />
        <form onSubmit={handleSubmit} className="flex min-h-0 flex-col">
          <DialogBody className="flex flex-col gap-4">
            <FormField label="用户名" required>
              {(field) => (
                <Input
                  {...field}
                  autoFocus
                  autoComplete="off"
                  placeholder="小写字母/数字，3-32 位"
                  value={username}
                  onChange={(event) => setUsername(event.target.value)}
                />
              )}
            </FormField>
            <div className="flex flex-col gap-1.5">
              <span className="text-sm font-medium text-ink">角色</span>
              <SegmentedControl
                aria-label="用户角色"
                value={role}
                onValueChange={(value) => setRole(value as Role)}
                options={[
                  { value: 'user', label: '普通用户' },
                  { value: 'admin', label: '管理员' },
                ]}
              />
            </div>
            <FormField label="临时密码" required>
              {(field) => (
                <div className="flex items-center gap-2">
                  <Input
                    {...field}
                    autoComplete="new-password"
                    value={password}
                    onChange={(event) => setPassword(event.target.value)}
                  />
                  <CopyButton value={password} size="sm" />
                </div>
              )}
            </FormField>
            <p className="text-xs text-ink-secondary">密码只在当前弹窗中展示，请复制后通过安全渠道交付。</p>
            {error && <p className="text-sm text-critical">{error}</p>}
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={() => onOpenChange(false)}>
              取消
            </Button>
            <Button type="submit" loading={create.isPending}>
              创建用户
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function MailboxListDialog({ target, onClose }: { target: AdminUser | null; onClose: () => void }) {
  return (
    <Dialog open={target !== null} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader
          title="已绑定邮箱"
          description={target ? `${target.username} 名下共 ${target.mailboxCount} 个地址` : undefined}
        />
        <DialogBody className="flex max-h-80 flex-col gap-2 overflow-y-auto">
          {target && target.mailboxes.length > 0 ? (
            target.mailboxes.map((address) => (
              <div key={address} className="flex items-center gap-2 rounded-md border border-line bg-canvas px-3 py-2">
                <code className="min-w-0 flex-1 break-all font-mono text-sm text-ink">{address}</code>
                <CopyButton value={address} size="sm" />
              </div>
            ))
          ) : (
            <p className="text-sm text-ink-secondary">该用户尚未绑定任何邮箱地址。</p>
          )}
        </DialogBody>
        <DialogFooter>
          <Button variant="secondary" onClick={onClose}>
            关闭
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function UserActionsMenu({
  user,
  isSelf,
  onViewMail,
  onViewMailboxes,
  onMailboxPolicy,
  onUpdate,
  onResetPassword,
  onDelete,
}: {
  user: AdminUser;
  isSelf: boolean;
  onViewMail: () => void;
  onViewMailboxes: () => void;
  onMailboxPolicy: () => void;
  onUpdate: (patch: Parameters<typeof adminApi.updateUser>[1]) => void;
  onResetPassword: () => void;
  onDelete: () => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <IconButton size="sm" aria-label="更多操作">
          <MoreHorizontal className="size-4" />
        </IconButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent>
        <DropdownMenuItem onSelect={onViewMail}>查看邮件</DropdownMenuItem>
        <DropdownMenuItem onSelect={onViewMailboxes}>查看绑定邮箱</DropdownMenuItem>
        <DropdownMenuItem disabled={user.role === 'admin'} onSelect={onMailboxPolicy}>邮箱权限</DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem disabled={isSelf} onSelect={() => onUpdate({ role: user.role === 'admin' ? 'user' : 'admin' })}>
          {user.role === 'admin' ? '降为普通用户' : '设为管理员'}
        </DropdownMenuItem>
        <DropdownMenuItem
          disabled={isSelf}
          onSelect={() => onUpdate({ status: user.status === 'active' ? 'disabled' : 'active' })}
        >
          {user.status === 'active' ? '禁用账户' : '启用账户'}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={onResetPassword}>重置密码</DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem tone="danger" disabled={isSelf} onSelect={onDelete}>
          删除用户
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function UsersPage() {
  const isMobile = useIsMobile();
  const currentUser = useCurrentUser();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: queryKeys.admin.users,
    queryFn: () => adminApi.listUsers(),
  });
  const [createOpen, setCreateOpen] = useState(false);
  const [resetting, setResetting] = useState<AdminUser | null>(null);
  const [deleting, setDeleting] = useState<AdminUser | null>(null);
  const [viewingMailboxes, setViewingMailboxes] = useState<AdminUser | null>(null);
  const [editingMailboxPolicy, setEditingMailboxPolicy] = useState<AdminUser | null>(null);

  const update = useMutation({
    mutationFn: ({ id, patch }: { id: number; patch: Parameters<typeof adminApi.updateUser>[1] }) =>
      adminApi.updateUser(id, patch),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: queryKeys.admin.users }),
    meta: { errorTitle: '更新用户失败' },
  });

  const remove = useMutation({
    mutationFn: (id: number) => adminApi.deleteUser(id),
    onSuccess: () => {
      toast({ title: '用户已删除', variant: 'success' });
      void queryClient.invalidateQueries({ queryKey: queryKeys.admin.users });
      setDeleting(null);
    },
    meta: { errorTitle: '删除失败' },
  });

  const [search, setSearch] = useState('');
  const users = useMemo(() => {
    const term = search.trim().toLowerCase();
    const list = data ?? [];
    return term ? list.filter((u) => u.username.toLowerCase().includes(term)) : list;
  }, [data, search]);

  return (
    <div className="mx-auto max-w-5xl">
      <PageHeader
        title="用户管理"
        description="管理平台账户的角色、状态、密码与邮箱权限。"
        actions={
          <Button onClick={() => setCreateOpen(true)}>
            <UserPlus className="size-4" />
            创建用户
          </Button>
        }
      />

      <div className="relative mb-4 max-w-xs">
        <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-ink-tertiary" />
        <Input
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder="搜索用户名"
          className="pl-9"
        />
      </div>

      {isLoading ? (
        <Skeleton className="h-48 w-full rounded-lg" />
      ) : isError ? (
        <QueryErrorState error={error} onRetry={() => void refetch()} />
      ) : isMobile ? (
        <CardList>
          {users.map((user) => {
            const isSelf = user.id === currentUser.id;
            return (
              <CardListItem
                key={user.id}
                title={
                  <>
                    <Avatar avatarUrl={user.avatarUrl} name={user.username} className="size-7 text-xs" />
                    <span className="truncate">{user.username}</span>
                  </>
                }
                meta={
                  <>
                    <Badge tone={user.role === 'admin' ? 'accent' : 'neutral'}>
                      {user.role === 'admin' ? '管理员' : '普通用户'}
                    </Badge>
                    <Badge tone={user.status === 'active' ? 'positive' : 'critical'}>
                      {user.status === 'active' ? '正常' : '已禁用'}
                    </Badge>
                    <span>邮箱 {user.mailboxCount} 个</span>
                    <Badge tone={user.mailboxPolicy ? 'accent' : 'neutral'}>
                      {user.role === 'admin' ? '权限豁免' : user.mailboxPolicy ? '专属配置' : '公共配置'}
                    </Badge>
                    <span title={user.lastLoginAt ? formatDateTime(user.lastLoginAt) : ''}>
                      {user.lastLoginAt ? `最近登录 ${formatRelativeTime(user.lastLoginAt)}` : '从未登录'}
                    </span>
                  </>
                }
                actions={
                  <UserActionsMenu
                    user={user}
                    isSelf={isSelf}
                    onViewMail={() => navigate(`/admin/users/${user.id}/mail`)}
                    onViewMailboxes={() => setViewingMailboxes(user)}
                    onMailboxPolicy={() => setEditingMailboxPolicy(user)}
                    onUpdate={(patch) => update.mutate({ id: user.id, patch })}
                    onResetPassword={() => setResetting(user)}
                    onDelete={() => setDeleting(user)}
                  />
                }
              />
            );
          })}
        </CardList>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>用户名</TableHead>
              <TableHead>角色</TableHead>
              <TableHead>状态</TableHead>
              <TableHead>邮箱数</TableHead>
              <TableHead>邮箱权限</TableHead>
              <TableHead>最近登录</TableHead>
              <TableHead className="text-right">操作</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {users.map((user) => {
              const isSelf = user.id === currentUser.id;
              return (
                <TableRow key={user.id}>
                  <TableCell>
                    <div className="flex items-center gap-2.5">
                      <Avatar avatarUrl={user.avatarUrl} name={user.username} className="size-7 text-xs" />
                      <span className="font-medium">{user.username}</span>
                    </div>
                  </TableCell>
                  <TableCell>
                    <Badge tone={user.role === 'admin' ? 'accent' : 'neutral'}>
                      {user.role === 'admin' ? '管理员' : '普通用户'}
                    </Badge>
                  </TableCell>
                  <TableCell>
                    <Badge tone={user.status === 'active' ? 'positive' : 'critical'}>
                      {user.status === 'active' ? '正常' : '已禁用'}
                    </Badge>
                  </TableCell>
                  <TableCell>
                    {user.mailboxCount > 0 ? (
                      <button
                        type="button"
                        className="text-ink-secondary underline decoration-line underline-offset-4 transition-colors hover:text-ink hover:decoration-ink"
                        title="查看绑定邮箱"
                        onClick={() => setViewingMailboxes(user)}
                      >
                        {user.mailboxCount}
                      </button>
                    ) : (
                      <span className="text-ink-secondary">0</span>
                    )}
                  </TableCell>
                  <TableCell>
                    <Badge tone={user.mailboxPolicy ? 'accent' : 'neutral'}>
                      {user.role === 'admin' ? '权限豁免' : user.mailboxPolicy ? '专属配置' : '公共配置'}
                    </Badge>
                  </TableCell>
                  <TableCell className="text-ink-tertiary" title={user.lastLoginAt ? formatDateTime(user.lastLoginAt) : ''}>
                    {user.lastLoginAt ? formatRelativeTime(user.lastLoginAt) : '从未'}
                  </TableCell>
                  <TableCell>
                    <div className="flex justify-end">
                      <UserActionsMenu
                        user={user}
                        isSelf={isSelf}
                        onViewMail={() => navigate(`/admin/users/${user.id}/mail`)}
                        onViewMailboxes={() => setViewingMailboxes(user)}
                        onMailboxPolicy={() => setEditingMailboxPolicy(user)}
                        onUpdate={(patch) => update.mutate({ id: user.id, patch })}
                        onResetPassword={() => setResetting(user)}
                        onDelete={() => setDeleting(user)}
                      />
                    </div>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      )}

      <MailboxListDialog target={viewingMailboxes} onClose={() => setViewingMailboxes(null)} />
      <MailboxPolicyDialog target={editingMailboxPolicy} onClose={() => setEditingMailboxPolicy(null)} />
      <ResetPasswordDialog target={resetting} onClose={() => setResetting(null)} />
      <CreateUserDialog open={createOpen} onOpenChange={setCreateOpen} />
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(next) => !next && setDeleting(null)}
        title="删除该用户？"
        description={
          deleting
            ? `删除 ${deleting.username} 将释放其 ${deleting.mailboxCount} 个认领地址（可供他人重新认领）、吊销 ${deleting.apiKeyCount} 个 API Key，并清除其头像与星标。邮件本身保留（随地址回未认领态）。此操作不可撤销。`
            : undefined
        }
        confirmLabel="删除"
        tone="danger"
        loading={remove.isPending}
        onConfirm={() => deleting && remove.mutate(deleting.id)}
      />
    </div>
  );
}
