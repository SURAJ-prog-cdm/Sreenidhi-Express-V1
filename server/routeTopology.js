// server/routeTopology.js — Canonical Route Topology & Area Cluster Resolver (₹0 Budget)
// Mirrors stops, clusters, and coordinates from src/data/sreenidhiData.ts

export const SREENIDHI_CAMPUS = {
  lat: 17.4571986,
  lng: 78.6652322,
  name: 'Sreenidhi University Campus (Yamnampet)',
};

export const ROUTE_TOPOLOGY = {
  'route-51': {
    routeId: 'route-51',
    routeNumber: 'Route 51',
    routeName: 'Erragadda — Ameerpet — Begumpet — Tarnaka — Moula Ali — SUH Campus',
    corridorSummary:
      'Erragadda → ESI-Erragadda → Ameerpet → Begumpet Lifestyle → Rasoolpura → Sangeeth → Mettuguda → Tarnaka Water Tank → Tarnaka White House → Lalapet → NTR Statue HB Colony → Moula Ali HB Colony → Moula Ali SP Nagar → SUH Campus',
    stops: [
      {
        id: 'r51-s1',
        name: 'Erragadda',
        shortName: 'Erragadda',
        lat: 17.4558,
        lng: 78.4294,
        sequence: 1,
        areaClusterId: 'cluster-erragadda-esi',
        areaClusterName: 'Erragadda–ESI Cluster',
        scheduledMorningTime: '07:10 AM',
        scheduledEveningTime: '06:45 PM',
        metroInterchange: {
          stationName: 'Erragadda Metro',
          line: 'Red Line',
          walkMinutes: 3,
          timeSavedMinutes: 20,
        },
        aliases: ['erragadda', 'erragadda metro', 'erragadda x road', 'erragadda junction'],
      },
      {
        id: 'r51-s2',
        name: 'ESI-Erragadda',
        shortName: 'ESI-Erragadda',
        lat: 17.4475,
        lng: 78.4373,
        sequence: 2,
        areaClusterId: 'cluster-erragadda-esi',
        areaClusterName: 'Erragadda–ESI Cluster',
        scheduledMorningTime: '07:15 AM',
        scheduledEveningTime: '06:40 PM',
        metroInterchange: {
          stationName: 'ESI Hospital Metro',
          line: 'Red Line',
          walkMinutes: 4,
          timeSavedMinutes: 18,
        },
        aliases: ['esi', 'esi erragadda', 'esi-erragadda', 'esi hospital', 'esi metro', 'esi hospital metro'],
      },
      {
        id: 'r51-s3',
        name: 'Ameerpet',
        shortName: 'Ameerpet',
        lat: 17.4375,
        lng: 78.4483,
        sequence: 3,
        areaClusterId: 'cluster-ameerpet-begumpet',
        areaClusterName: 'Ameerpet–Begumpet Cluster',
        scheduledMorningTime: '07:22 AM',
        scheduledEveningTime: '06:33 PM',
        metroInterchange: {
          stationName: 'Ameerpet Interchange',
          line: 'Red/Blue Line',
          walkMinutes: 2,
          timeSavedMinutes: 25,
        },
        aliases: ['ameerpet', 'ameerpet metro', 'ameerpet junction', 'ameerpet x road', 'ameerpet interchange'],
      },
      {
        id: 'r51-s4',
        name: 'Begumpet Life Style',
        shortName: 'Begumpet Lifestyle',
        lat: 17.4384,
        lng: 78.4582,
        sequence: 4,
        areaClusterId: 'cluster-ameerpet-begumpet',
        areaClusterName: 'Ameerpet–Begumpet Cluster',
        scheduledMorningTime: '07:27 AM',
        scheduledEveningTime: '06:28 PM',
        aliases: ['begumpet life style', 'begumpet lifestyle', 'lifestyle begumpet', 'begumpet'],
      },
      {
        id: 'r51-s5',
        name: 'Begumpet Rasoolpura',
        shortName: 'Rasoolpura',
        lat: 17.4433,
        lng: 78.4758,
        sequence: 5,
        areaClusterId: 'cluster-ameerpet-begumpet',
        areaClusterName: 'Ameerpet–Begumpet Cluster',
        scheduledMorningTime: '07:32 AM',
        scheduledEveningTime: '06:23 PM',
        metroInterchange: {
          stationName: 'Rasoolpura Metro',
          line: 'Blue Line',
          walkMinutes: 3,
          timeSavedMinutes: 15,
        },
        aliases: ['rasoolpura', 'begumpet rasoolpura', 'rasoolpura metro', 'rasoolpura junction'],
      },
      {
        id: 'r51-s6',
        name: 'Sangeeth',
        shortName: 'Sangeeth',
        lat: 17.4428,
        lng: 78.5008,
        sequence: 6,
        areaClusterId: 'cluster-sangeeth-mettuguda',
        areaClusterName: 'Sangeeth–Mettuguda Cluster',
        scheduledMorningTime: '07:40 AM',
        scheduledEveningTime: '06:15 PM',
        aliases: ['sangeeth', 'sangeeth junction', 'sangeeth theatre', 'sangeeth circle', 'secunderabad sangeeth'],
      },
      {
        id: 'r51-s7',
        name: 'Mettuguda',
        shortName: 'Mettuguda',
        lat: 17.4355,
        lng: 78.5196,
        sequence: 7,
        areaClusterId: 'cluster-sangeeth-mettuguda',
        areaClusterName: 'Sangeeth–Mettuguda Cluster',
        scheduledMorningTime: '07:46 AM',
        scheduledEveningTime: '06:09 PM',
        metroInterchange: {
          stationName: 'Mettuguda Metro',
          line: 'Blue Line',
          walkMinutes: 3,
          timeSavedMinutes: 18,
        },
        aliases: ['mettuguda', 'mettuguda metro', 'mettuguda junction', 'mettuguda circle'],
      },
      {
        id: 'r51-s8',
        name: 'Tarnaka Water Tank',
        shortName: 'Tarnaka Water Tank',
        lat: 17.4279,
        lng: 78.5326,
        sequence: 8,
        areaClusterId: 'cluster-tarnaka-lalapet',
        areaClusterName: 'Tarnaka–Lalapet Cluster',
        scheduledMorningTime: '07:52 AM',
        scheduledEveningTime: '06:03 PM',
        metroInterchange: {
          stationName: 'Tarnaka Metro',
          line: 'Blue Line',
          walkMinutes: 4,
          timeSavedMinutes: 15,
        },
        aliases: ['tarnaka water tank', 'tarnaka tank', 'water tank tarnaka', 'tarnaka metro'],
      },
      {
        id: 'r51-s9',
        name: 'Tarnaka White House',
        shortName: 'Tarnaka White House',
        lat: 17.4318,
        lng: 78.5360,
        sequence: 9,
        areaClusterId: 'cluster-tarnaka-lalapet',
        areaClusterName: 'Tarnaka–Lalapet Cluster',
        scheduledMorningTime: '07:55 AM',
        scheduledEveningTime: '06:00 PM',
        aliases: ['tarnaka white house', 'white house tarnaka', 'white house'],
      },
      {
        id: 'r51-s10',
        name: 'Lalapet',
        shortName: 'Lalapet',
        lat: 17.4397,
        lng: 78.5424,
        sequence: 10,
        areaClusterId: 'cluster-tarnaka-lalapet',
        areaClusterName: 'Tarnaka–Lalapet Cluster',
        scheduledMorningTime: '08:00 AM',
        scheduledEveningTime: '05:55 PM',
        aliases: ['lalapet', 'lalapet bridge', 'lalapet flyover', 'lalapet junction'],
      },
      {
        id: 'r51-s11',
        name: 'NTR Statue HB Colony',
        shortName: 'NTR Statue HB',
        lat: 17.4565,
        lng: 78.5542,
        sequence: 11,
        areaClusterId: 'cluster-moulali-hb',
        areaClusterName: 'Moula Ali–HB Colony Cluster',
        scheduledMorningTime: '08:07 AM',
        scheduledEveningTime: '05:48 PM',
        aliases: ['ntr statue hb colony', 'ntr statue hb', 'ntr statue', 'hb colony ntr statue'],
      },
      {
        id: 'r51-s12',
        name: 'Moula Ali HB Colony',
        shortName: 'Moula Ali HB',
        lat: 17.4628,
        lng: 78.5586,
        sequence: 12,
        areaClusterId: 'cluster-moulali-hb',
        areaClusterName: 'Moula Ali–HB Colony Cluster',
        scheduledMorningTime: '08:11 AM',
        scheduledEveningTime: '05:44 PM',
        aliases: ['moulali hb colony', 'moula ali hb colony', 'moulali hb', 'moula ali hb', 'hb colony'],
      },
      {
        id: 'r51-s13',
        name: 'Moula Ali SP Nagar',
        shortName: 'Moula Ali SP Nagar',
        lat: 17.4681,
        lng: 78.5561,
        sequence: 13,
        areaClusterId: 'cluster-moulali-hb',
        areaClusterName: 'Moula Ali–HB Colony Cluster',
        scheduledMorningTime: '08:15 AM',
        scheduledEveningTime: '05:40 PM',
        aliases: ['moulali sp nagar', 'moula ali sp nagar', 'sp nagar moulali', 'sp nagar moula ali', 'sp nagar'],
      },
      {
        id: 'r51-s14',
        name: 'Sreenidhi University Campus (Yamnampet)',
        shortName: 'SUH Campus',
        lat: 17.4571986,
        lng: 78.6652322,
        sequence: 14,
        areaClusterId: 'cluster-campus',
        areaClusterName: 'Sreenidhi University Hub',
        scheduledMorningTime: '08:45 AM',
        scheduledEveningTime: '05:10 PM',
        aliases: ['sreenidhi university', 'snist', 'suh campus', 'campus', 'yamnampet'],
      },
    ],
    clusters: [
      {
        areaClusterId: 'cluster-erragadda-esi',
        areaClusterName: 'Erragadda–ESI Cluster',
        stopIds: ['r51-s1', 'r51-s2'],
        estimatedMinutesSaved: 12,
        estimatedKmSaved: 3.5,
      },
      {
        areaClusterId: 'cluster-ameerpet-begumpet',
        areaClusterName: 'Ameerpet–Begumpet Cluster',
        stopIds: ['r51-s3', 'r51-s4', 'r51-s5'],
        estimatedMinutesSaved: 16,
        estimatedKmSaved: 4.8,
      },
      {
        areaClusterId: 'cluster-sangeeth-mettuguda',
        areaClusterName: 'Sangeeth–Mettuguda Cluster',
        stopIds: ['r51-s6', 'r51-s7'],
        estimatedMinutesSaved: 14,
        estimatedKmSaved: 3.8,
      },
      {
        areaClusterId: 'cluster-tarnaka-lalapet',
        areaClusterName: 'Tarnaka–Lalapet Cluster',
        stopIds: ['r51-s8', 'r51-s9', 'r51-s10'],
        estimatedMinutesSaved: 15,
        estimatedKmSaved: 4.2,
      },
      {
        areaClusterId: 'cluster-moulali-hb',
        areaClusterName: 'Moula Ali–HB Colony Cluster',
        stopIds: ['r51-s11', 'r51-s12', 'r51-s13'],
        estimatedMinutesSaved: 18,
        estimatedKmSaved: 5.2,
      },
      {
        areaClusterId: 'cluster-campus',
        areaClusterName: 'Sreenidhi University Hub',
        stopIds: ['r51-s14'],
        estimatedMinutesSaved: 0,
        estimatedKmSaved: 0,
      },
    ],
  },
  'route-14': {
    routeId: 'route-14',
    routeNumber: 'Route 14',
    routeName: 'Secunderabad — Uppal — Ghatkesar Corridor',
    stops: [
      {
        id: 'r14-s1',
        name: 'Secunderabad Clock Tower',
        shortName: 'Secunderabad',
        lat: 17.4419,
        lng: 78.5015,
        sequence: 1,
        areaClusterId: 'cluster-sec-tarnaka',
        areaClusterName: 'Secunderabad–Tarnaka Cluster',
        aliases: ['secunderabad', 'clock tower', 'secunderabad clock tower', 'secunderabad station'],
      },
      {
        id: 'r14-s2',
        name: 'Tarnaka Metro Station',
        shortName: 'Tarnaka',
        lat: 17.4278,
        lng: 78.5326,
        sequence: 2,
        areaClusterId: 'cluster-sec-tarnaka',
        areaClusterName: 'Secunderabad–Tarnaka Cluster',
        aliases: ['tarnaka', 'tarnaka junction', 'tarnaka metro', 'tarnaka x road', 'tarnaka metro station', 'tarnaka x roads'],
      },
      {
        id: 'r14-s3',
        name: 'Habsiguda Metro X Road',
        shortName: 'Habsiguda',
        lat: 17.4203,
        lng: 78.5407,
        sequence: 3,
        areaClusterId: 'cluster-habsi-nacharam',
        areaClusterName: 'Habsiguda–Nacharam Cluster',
        aliases: ['habsiguda', 'habsiguda street 8', 'habsiguda metro', 'habsiguda x road', 'habsiguda metro x road', 'h8', 'habsiguda x roads'],
      },
      {
        id: 'r14-s4',
        name: 'Nacharam Industrial Circle',
        shortName: 'Nacharam',
        lat: 17.4262,
        lng: 78.5567,
        sequence: 4,
        areaClusterId: 'cluster-habsi-nacharam',
        areaClusterName: 'Habsiguda–Nacharam Cluster',
        aliases: ['nacharam', 'nacharam industrial', 'nacharam circle', 'nacharam industrial circle'],
      },
      {
        id: 'r14-s5',
        name: 'Uppal Metro Ring Road',
        shortName: 'Uppal Metro',
        lat: 17.4018,
        lng: 78.5602,
        sequence: 5,
        areaClusterId: 'cluster-uppal-boduppal',
        areaClusterName: 'Uppal–Boduppal Cluster',
        aliases: ['uppal', 'uppal metro', 'uppal metro station', 'uppal metro ring road', 'uppal ring road', 'uppal x road'],
      },
      {
        id: 'r14-s6',
        name: 'Boduppal Arch (Peerzadiguda)',
        shortName: 'Boduppal',
        lat: 17.4119,
        lng: 78.5831,
        sequence: 6,
        areaClusterId: 'cluster-uppal-boduppal',
        areaClusterName: 'Uppal–Boduppal Cluster',
        aliases: ['boduppal', 'boduppal arch', 'boduppal x roads', 'boduppal x road', 'peerzadiguda', 'peerzadiguda kaman', 'boduppal arch (peerzadiguda)'],
      },
      {
        id: 'r14-s7',
        name: 'Narapally Chowrasta',
        shortName: 'Narapally',
        lat: 17.4270,
        lng: 78.6152,
        sequence: 7,
        areaClusterId: 'cluster-narapally-ghatkesar',
        areaClusterName: 'Narapally–Ghatkesar Cluster',
        aliases: ['narapally', 'narapally chowrasta', 'narapally junction'],
      },
      {
        id: 'r14-s8',
        name: 'Ghatkesar Junction (ORR Exit 9)',
        shortName: 'Ghatkesar',
        lat: 17.4488,
        lng: 78.6815,
        sequence: 8,
        areaClusterId: 'cluster-narapally-ghatkesar',
        areaClusterName: 'Narapally–Ghatkesar Cluster',
        aliases: ['ghatkesar', 'ghatkesar junction', 'ghatkesar junction (orr exit 9)', 'orr exit 9'],
      },
      {
        id: 'r14-s9',
        name: 'Sreenidhi University Campus (Yamnampet)',
        shortName: 'SUH Campus',
        lat: SREENIDHI_CAMPUS.lat,
        lng: SREENIDHI_CAMPUS.lng,
        sequence: 9,
        areaClusterId: 'cluster-campus',
        areaClusterName: 'Sreenidhi University Hub',
        aliases: ['campus', 'suh campus', 'sreenidhi', 'yamnampet', 'sreenidhi university campus', 'sreenidhi university campus (yamnampet)'],
      },
    ],
    clusters: [
      {
        areaClusterId: 'cluster-sec-tarnaka',
        areaClusterName: 'Secunderabad–Tarnaka Cluster',
        stopIds: ['r14-s1', 'r14-s2'],
        estimatedMinutesSaved: 15,
        estimatedKmSaved: 4.5,
      },
      {
        areaClusterId: 'cluster-habsi-nacharam',
        areaClusterName: 'Habsiguda–Nacharam Cluster',
        stopIds: ['r14-s3', 'r14-s4'],
        estimatedMinutesSaved: 12,
        estimatedKmSaved: 3.2,
      },
      {
        areaClusterId: 'cluster-uppal-boduppal',
        areaClusterName: 'Uppal–Boduppal Cluster',
        stopIds: ['r14-s5', 'r14-s6'],
        estimatedMinutesSaved: 10,
        estimatedKmSaved: 2.8,
      },
      {
        areaClusterId: 'cluster-narapally-ghatkesar',
        areaClusterName: 'Narapally–Ghatkesar Cluster',
        stopIds: ['r14-s7', 'r14-s8'],
        estimatedMinutesSaved: 8,
        estimatedKmSaved: 2.2,
      },
      {
        areaClusterId: 'cluster-campus',
        areaClusterName: 'Sreenidhi University Hub',
        stopIds: ['r14-s9'],
        estimatedMinutesSaved: 0,
        estimatedKmSaved: 0,
      },
    ],
  },
  'route-15': {
    routeId: 'route-15',
    routeNumber: 'Route 15',
    routeName: 'LB Nagar — Nagole — Uppal — Ghatkesar Corridor',
    stops: [
      {
        id: 'r15-s1',
        name: 'LB Nagar Ring Road Metro',
        shortName: 'LB Nagar',
        lat: 17.3457,
        lng: 78.5522,
        sequence: 1,
        areaClusterId: 'cluster-lbnagar',
        areaClusterName: 'LB Nagar–Nagole Cluster',
        aliases: ['lb nagar', 'lb nagar ring road', 'lb nagar metro'],
      },
      {
        id: 'r15-s2',
        name: 'Nagole Metro Station',
        shortName: 'Nagole Metro',
        lat: 17.3908,
        lng: 78.5585,
        sequence: 2,
        areaClusterId: 'cluster-lbnagar',
        areaClusterName: 'LB Nagar–Nagole Cluster',
        aliases: ['nagole', 'nagole metro', 'nagole metro station'],
      },
      {
        id: 'r15-s3',
        name: 'Uppal Ring Road',
        shortName: 'Uppal',
        lat: 17.4018,
        lng: 78.5602,
        sequence: 3,
        areaClusterId: 'cluster-uppal-boduppal',
        areaClusterName: 'Uppal–Boduppal Cluster',
        aliases: ['uppal', 'uppal ring road', 'uppal metro', 'uppal metro station'],
      },
      {
        id: 'r15-s4',
        name: 'Narapally Junction',
        shortName: 'Narapally',
        lat: 17.4270,
        lng: 78.6152,
        sequence: 4,
        areaClusterId: 'cluster-narapally-ghatkesar',
        areaClusterName: 'Narapally–Ghatkesar Cluster',
        aliases: ['narapally', 'narapally junction', 'narapally chowrasta'],
      },
      {
        id: 'r15-s5',
        name: 'Sreenidhi University Campus',
        shortName: 'SUH Campus',
        lat: SREENIDHI_CAMPUS.lat,
        lng: SREENIDHI_CAMPUS.lng,
        sequence: 5,
        areaClusterId: 'cluster-campus',
        areaClusterName: 'Sreenidhi University Hub',
        aliases: ['campus', 'suh campus', 'sreenidhi'],
      },
    ],
    clusters: [
      {
        areaClusterId: 'cluster-lbnagar',
        areaClusterName: 'LB Nagar–Nagole Cluster',
        stopIds: ['r15-s1', 'r15-s2'],
        estimatedMinutesSaved: 14,
        estimatedKmSaved: 3.5,
      },
      {
        areaClusterId: 'cluster-uppal-boduppal',
        areaClusterName: 'Uppal–Boduppal Cluster',
        stopIds: ['r15-s3'],
        estimatedMinutesSaved: 8,
        estimatedKmSaved: 2.0,
      },
      {
        areaClusterId: 'cluster-narapally-ghatkesar',
        areaClusterName: 'Narapally–Ghatkesar Cluster',
        stopIds: ['r15-s4'],
        estimatedMinutesSaved: 6,
        estimatedKmSaved: 1.5,
      },
      {
        areaClusterId: 'cluster-campus',
        areaClusterName: 'Sreenidhi University Hub',
        stopIds: ['r15-s5'],
        estimatedMinutesSaved: 0,
        estimatedKmSaved: 0,
      },
    ],
  },
  'route-18': {
    routeId: 'route-18',
    routeNumber: 'Route 18',
    routeName: 'ECIL — Sainikpuri — Cherlapally — Ghatkesar Corridor',
    stops: [
      {
        id: 'r18-s1',
        name: 'ECIL X Roads Bus Terminal',
        shortName: 'ECIL',
        lat: 17.4696,
        lng: 78.5608,
        sequence: 1,
        areaClusterId: 'cluster-ecil',
        areaClusterName: 'ECIL–Sainikpuri Cluster',
        aliases: ['ecil', 'ecil x roads', 'ecil bus terminal'],
      },
      {
        id: 'r18-s2',
        name: 'Sainikpuri X Roads',
        shortName: 'Sainikpuri',
        lat: 17.4846,
        lng: 78.5458,
        sequence: 2,
        areaClusterId: 'cluster-ecil',
        areaClusterName: 'ECIL–Sainikpuri Cluster',
        aliases: ['sainikpuri', 'sainikpuri x roads'],
      },
      {
        id: 'r18-s3',
        name: 'Cherlapally Industrial Phase II',
        shortName: 'Cherlapally',
        lat: 17.4651,
        lng: 78.5999,
        sequence: 3,
        areaClusterId: 'cluster-cherla',
        areaClusterName: 'Cherlapally–Ghatkesar Cluster',
        aliases: ['cherlapally', 'cherlapally industrial'],
      },
      {
        id: 'r18-s4',
        name: 'Ghatkesar Junction',
        shortName: 'Ghatkesar',
        lat: 17.4488,
        lng: 78.6815,
        sequence: 4,
        areaClusterId: 'cluster-cherla',
        areaClusterName: 'Cherlapally–Ghatkesar Cluster',
        aliases: ['ghatkesar', 'ghatkesar junction'],
      },
      {
        id: 'r18-s5',
        name: 'Sreenidhi University Campus',
        shortName: 'SUH Campus',
        lat: SREENIDHI_CAMPUS.lat,
        lng: SREENIDHI_CAMPUS.lng,
        sequence: 5,
        areaClusterId: 'cluster-campus',
        areaClusterName: 'Sreenidhi University Hub',
        aliases: ['campus', 'suh campus', 'sreenidhi'],
      },
    ],
    clusters: [
      {
        areaClusterId: 'cluster-ecil',
        areaClusterName: 'ECIL–Sainikpuri Cluster',
        stopIds: ['r18-s1', 'r18-s2'],
        estimatedMinutesSaved: 12,
        estimatedKmSaved: 3.0,
      },
      {
        areaClusterId: 'cluster-cherla',
        areaClusterName: 'Cherlapally–Ghatkesar Cluster',
        stopIds: ['r18-s3', 'r18-s4'],
        estimatedMinutesSaved: 10,
        estimatedKmSaved: 2.5,
      },
      {
        areaClusterId: 'cluster-campus',
        areaClusterName: 'Sreenidhi University Hub',
        stopIds: ['r18-s5'],
        estimatedMinutesSaved: 0,
        estimatedKmSaved: 0,
      },
    ],
  },
  'route-8': {
    routeId: 'route-8',
    routeNumber: 'Route 08',
    routeName: 'Dilsukhnagar — Hayathnagar Corridor',
    stops: [
      {
        id: 'r08-s1',
        name: 'Dilsukhnagar Metro Station',
        shortName: 'Dilsukhnagar',
        lat: 17.3688,
        lng: 78.5247,
        sequence: 1,
        areaClusterId: 'cluster-south',
        areaClusterName: 'Dilsukhnagar–Hayathnagar Cluster',
        aliases: ['dilsukhnagar', 'dilsukhnagar metro'],
      },
      {
        id: 'r08-s2',
        name: 'Hayathnagar Bus Stand',
        shortName: 'Hayathnagar',
        lat: 17.3263,
        lng: 78.6001,
        sequence: 2,
        areaClusterId: 'cluster-south',
        areaClusterName: 'Dilsukhnagar–Hayathnagar Cluster',
        aliases: ['hayathnagar', 'hayathnagar bus stand'],
      },
      {
        id: 'r08-s3',
        name: 'Sreenidhi University Campus',
        shortName: 'SUH Campus',
        lat: SREENIDHI_CAMPUS.lat,
        lng: SREENIDHI_CAMPUS.lng,
        sequence: 3,
        areaClusterId: 'cluster-campus',
        areaClusterName: 'Sreenidhi University Hub',
        aliases: ['campus', 'suh campus', 'sreenidhi'],
      },
    ],
    clusters: [
      {
        areaClusterId: 'cluster-south',
        areaClusterName: 'Dilsukhnagar–Hayathnagar Cluster',
        stopIds: ['r08-s1', 'r08-s2'],
        estimatedMinutesSaved: 15,
        estimatedKmSaved: 4.0,
      },
      {
        areaClusterId: 'cluster-campus',
        areaClusterName: 'Sreenidhi University Hub',
        stopIds: ['r08-s3'],
        estimatedMinutesSaved: 0,
        estimatedKmSaved: 0,
      },
    ],
  },
  'route-11': {
    routeId: 'route-11',
    routeNumber: 'Route 11',
    routeName: 'Kukatpally — Ameerpet — Paradise — SUH Express',
    stops: [
      {
        id: 'r11-s1',
        name: 'JNTU Kukatpally Metro',
        shortName: 'JNTU Metro',
        lat: 17.4988,
        lng: 78.3887,
        sequence: 1,
        areaClusterId: 'cluster-west',
        areaClusterName: 'Kukatpally–Ameerpet Cluster',
        aliases: ['jntu', 'jntu metro', 'kukatpally', 'jntu kukatpally'],
      },
      {
        id: 'r11-s2',
        name: 'Ameerpet Interchange Metro',
        shortName: 'Ameerpet',
        lat: 17.4375,
        lng: 78.4483,
        sequence: 2,
        areaClusterId: 'cluster-west',
        areaClusterName: 'Kukatpally–Ameerpet Cluster',
        aliases: ['ameerpet', 'ameerpet metro', 'ameerpet interchange'],
      },
      {
        id: 'r11-s3',
        name: 'Sreenidhi University Campus',
        shortName: 'SUH Campus',
        lat: SREENIDHI_CAMPUS.lat,
        lng: SREENIDHI_CAMPUS.lng,
        sequence: 3,
        areaClusterId: 'cluster-campus',
        areaClusterName: 'Sreenidhi University Hub',
        aliases: ['campus', 'suh campus', 'sreenidhi'],
      },
    ],
    clusters: [
      {
        areaClusterId: 'cluster-west',
        areaClusterName: 'Kukatpally–Ameerpet Cluster',
        stopIds: ['r11-s1', 'r11-s2'],
        estimatedMinutesSaved: 14,
        estimatedKmSaved: 3.5,
      },
      {
        areaClusterId: 'cluster-campus',
        areaClusterName: 'Sreenidhi University Hub',
        stopIds: ['r11-s3'],
        estimatedMinutesSaved: 0,
        estimatedKmSaved: 0,
      },
    ],
  },
  'route-22': {
    routeId: 'route-22',
    routeNumber: 'Route 22',
    routeName: 'Dilsukhnagar — Hayathnagar — ORR Express',
    stops: [
      {
        id: 'r22-s1',
        name: 'Dilsukhnagar Metro Station',
        shortName: 'Dilsukhnagar',
        lat: 17.3688,
        lng: 78.5247,
        sequence: 1,
        areaClusterId: 'cluster-south',
        areaClusterName: 'Dilsukhnagar–Hayathnagar Cluster',
        aliases: ['dilsukhnagar', 'dilsukhnagar metro'],
      },
      {
        id: 'r22-s2',
        name: 'Hayathnagar Bus Stand',
        shortName: 'Hayathnagar',
        lat: 17.3263,
        lng: 78.6001,
        sequence: 2,
        areaClusterId: 'cluster-south',
        areaClusterName: 'Dilsukhnagar–Hayathnagar Cluster',
        aliases: ['hayathnagar', 'hayathnagar bus stand'],
      },
      {
        id: 'r22-s3',
        name: 'Sreenidhi University Campus',
        shortName: 'SUH Campus',
        lat: SREENIDHI_CAMPUS.lat,
        lng: SREENIDHI_CAMPUS.lng,
        sequence: 3,
        areaClusterId: 'cluster-campus',
        areaClusterName: 'Sreenidhi University Hub',
        aliases: ['campus', 'suh campus', 'sreenidhi'],
      },
    ],
    clusters: [
      {
        areaClusterId: 'cluster-south',
        areaClusterName: 'Dilsukhnagar–Hayathnagar Cluster',
        stopIds: ['r22-s1', 'r22-s2'],
        estimatedMinutesSaved: 15,
        estimatedKmSaved: 4.0,
      },
      {
        areaClusterId: 'cluster-campus',
        areaClusterName: 'Sreenidhi University Hub',
        stopIds: ['r22-s3'],
        estimatedMinutesSaved: 0,
        estimatedKmSaved: 0,
      },
    ],
  },
};

/** Normalize route identifier: 'Route 14 (Secunderabad)' -> 'route-14' */
export function normalizeRouteTopologyId(s) {
  const text = String(s ?? '').trim();
  if (!text) return '';
  const m = /\broute[\s_-]*(\d+)\b/i.exec(text) || /(\d+)/.exec(text);
  return m ? `route-${parseInt(m[1], 10)}` : text.toLowerCase();
}

/**
 * Resolves a pickup stop name, id, or alias to a canonical stop & area cluster.
 * Returns { stopId, stopName, areaClusterId, areaClusterName, lat, lng, sequence } or null.
 */
export function resolveStopForStudent(routeId, pickupStopText, { allowSubstring = true, allowCrossRoute = false } = {}) {
  if (!pickupStopText || typeof pickupStopText !== 'string') return null;
  const normRoute = normalizeRouteTopologyId(routeId);
  const route = ROUTE_TOPOLOGY[normRoute];
  if (!route && !allowCrossRoute) return null;

  const raw = pickupStopText.trim();
  const lower = raw.toLowerCase().replace(/[^a-z0-9]/g, ' ').replace(/\s+/g, ' ').trim();

  if (route) {
    // 1. Direct match on stop.id (case-insensitive)
    const byId = route.stops.find((s) => s.id.toLowerCase() === raw.toLowerCase());
    if (byId) {
      return {
        stopId: byId.id,
        stopName: byId.name,
        areaClusterId: byId.areaClusterId,
        areaClusterName: byId.areaClusterName,
        lat: byId.lat,
        lng: byId.lng,
        sequence: byId.sequence,
      };
    }

    // 2. Exact match on stop.name or stop.shortName
    const byName = route.stops.find(
      (s) => s.name.toLowerCase() === raw.toLowerCase() || s.shortName.toLowerCase() === raw.toLowerCase()
    );
    if (byName) {
      return {
        stopId: byName.id,
        stopName: byName.name,
        areaClusterId: byName.areaClusterId,
        areaClusterName: byName.areaClusterName,
        lat: byName.lat,
        lng: byName.lng,
        sequence: byName.sequence,
      };
    }

    // 3. Exact alias match
    for (const stop of route.stops) {
      for (const alias of stop.aliases || []) {
        const aliasNorm = alias.toLowerCase().replace(/[^a-z0-9]/g, ' ').replace(/\s+/g, ' ').trim();
        if (lower.length > 0 && lower === aliasNorm) {
          return {
            stopId: stop.id,
            stopName: stop.name,
            areaClusterId: stop.areaClusterId,
            areaClusterName: stop.areaClusterName,
            lat: stop.lat,
            lng: stop.lng,
            sequence: stop.sequence,
          };
        }
      }
    }

    // 4. Substring alias match (prefer longer aliases; disabled in strict security lookup)
    let bestMatch = null;
    let bestMatchLen = 0;
    if (allowSubstring) {
      for (const stop of route.stops) {
        for (const alias of stop.aliases || []) {
          const aliasNorm = alias.toLowerCase().replace(/[^a-z0-9]/g, ' ').replace(/\s+/g, ' ').trim();
          if (aliasNorm.length >= 4 && lower.length >= 4 && lower.includes(aliasNorm)) {
            if (aliasNorm.length > bestMatchLen) {
              bestMatchLen = aliasNorm.length;
              bestMatch = {
                stopId: stop.id,
                stopName: stop.name,
                areaClusterId: stop.areaClusterId,
                areaClusterName: stop.areaClusterName,
                lat: stop.lat,
                lng: stop.lng,
                sequence: stop.sequence,
              };
            }
          }
        }
      }
    }
    if (bestMatch) return bestMatch;
  }
  if (!allowCrossRoute) return null;

  // 5. Optional fallback search across all defined routes when explicitly allowed
  let crossBest = null;
  let crossBestLen = 0;
  for (const [rKey, rObj] of Object.entries(ROUTE_TOPOLOGY)) {
    if (rKey === normRoute) continue;
    for (const stop of rObj.stops) {
      if (
        stop.id.toLowerCase() === raw.toLowerCase() ||
        stop.name.toLowerCase() === raw.toLowerCase() ||
        stop.shortName.toLowerCase() === raw.toLowerCase()
      ) {
        return {
          stopId: stop.id,
          stopName: stop.name,
          areaClusterId: stop.areaClusterId,
          areaClusterName: stop.areaClusterName,
          lat: stop.lat,
          lng: stop.lng,
          sequence: stop.sequence,
        };
      }
      for (const alias of stop.aliases || []) {
        const aliasNorm = alias.toLowerCase().replace(/[^a-z0-9]/g, ' ').replace(/\s+/g, ' ').trim();
        const isExact = lower.length > 0 && lower === aliasNorm;
        const isSub = allowSubstring && aliasNorm.length >= 4 && lower.length >= 4 && lower.includes(aliasNorm);
        if ((isExact || isSub) && aliasNorm.length > crossBestLen) {
          crossBestLen = aliasNorm.length;
          crossBest = {
            stopId: stop.id,
            stopName: stop.name,
            areaClusterId: stop.areaClusterId,
            areaClusterName: stop.areaClusterName,
            lat: stop.lat,
            lng: stop.lng,
            sequence: stop.sequence,
          };
        }
      }
    }
  }

  return crossBest;
}

export function getRouteStops(routeId) {
  const norm = normalizeRouteTopologyId(routeId);
  return ROUTE_TOPOLOGY[norm]?.stops || [];
}

export function getRouteClusters(routeId) {
  const norm = normalizeRouteTopologyId(routeId);
  return ROUTE_TOPOLOGY[norm]?.clusters || [];
}
