import React, { useMemo } from 'react';
import { Bus, GraduationCap, LogOut, ShieldCheck, UserCheck } from 'lucide-react';
import { useCommuteSimulation } from '../../context/useCommuteSimulation';
import { nativeDeviceService } from '../../services/nativeDeviceService';
import { audioSpeechService } from '../../services/audioSpeechService';
import type { PortalView } from '../../types/transit';

const MobileBottomNavComponent: React.FC = () => {
  const { activeView, setActiveView, currentUser, logoutUser } = useCommuteSimulation();

  const tabs = useMemo(() => {
    if (!currentUser) {
      return [{ id: 'STUDENT_LOGIN' as PortalView, label: 'Sign In', icon: UserCheck }];
    }
    if (currentUser.role === 'ADMIN') {
      return [
        { id: 'ADMIN' as PortalView, label: 'Admin', icon: ShieldCheck },
        { id: 'STUDENT' as PortalView, label: 'Student', icon: GraduationCap },
        { id: 'DRIVER' as PortalView, label: 'Driver', icon: Bus },
      ];
    }
    if (currentUser.role === 'DRIVER') {
      return [{ id: 'DRIVER' as PortalView, label: 'Driver Cabin', icon: Bus }];
    }
    return [{ id: 'STUDENT' as PortalView, label: 'Commute', icon: GraduationCap }];
  }, [currentUser]);

  const handleSelectTab = (id: PortalView) => {
    void nativeDeviceService.triggerHaptic('light');
    audioSpeechService.playClickTone();
    setActiveView(id);
  };

  if (!currentUser) {
    return null; // Don't show bottom navigation on login screen
  }

  return (
    <nav
      aria-label="Mobile App Bottom Navigation"
      className="border-t border-slate-200/80 bg-white/92 px-3 pt-1.5 pb-[max(0.5rem,env(safe-area-inset-bottom))] backdrop-blur-xl dark:border-white/8 dark:bg-[#0B0E14]/92"
    >
      <div className={`grid gap-2 ${tabs.length === 1 ? 'grid-cols-2' : tabs.length === 2 ? 'grid-cols-3' : 'grid-cols-4'}`}>
        {tabs.map((tab) => {
          const Icon = tab.icon;
          const active = activeView === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => handleSelectTab(tab.id)}
              className={`tactile-btn flex flex-col items-center justify-center gap-0.5 rounded-2xl py-1.5 text-[10px] font-bold transition cursor-pointer ${
                active
                  ? 'bg-slate-900 text-white dark:bg-white dark:text-slate-950'
                  : 'text-slate-500 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-white/5 dark:hover:text-white'
              }`}
            >
              <Icon className={`h-4 w-4 transition-transform ${active ? 'scale-105' : ''}`} />
              <span>{tab.label}</span>
            </button>
          );
        })}

        <button
          type="button"
          onClick={() => {
            void nativeDeviceService.triggerHaptic('medium');
            audioSpeechService.playClickTone();
            logoutUser();
          }}
          className="tactile-btn flex flex-col items-center justify-center gap-0.5 rounded-2xl py-1.5 text-[10px] font-bold text-slate-500 hover:bg-rose-50 hover:text-rose-600 dark:text-slate-400 dark:hover:bg-rose-950/40 dark:hover:text-rose-400 transition cursor-pointer"
          title="Sign out of current role"
        >
          <LogOut className="h-4 w-4" />
          <span>Logout</span>
        </button>
      </div>
    </nav>
  );
};

export const MobileBottomNav = React.memo(MobileBottomNavComponent);
